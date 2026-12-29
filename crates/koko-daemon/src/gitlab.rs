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
const MAX_ERROR_BYTES: usize = 64 * 1024;
const MAX_REASON_CHARS: usize = 300;

/// A GitLab HTTP failure carrying GitLab's own explanation, when it sent one.
#[derive(Debug)]
struct ApiFailure {
    status: StatusCode,
    reason: Option<String>,
}

impl std::fmt::Display for ApiFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", api_error_text(self.status, self.reason.as_deref()))
    }
}

impl std::error::Error for ApiFailure {}

fn api_error_text(status: StatusCode, reason: Option<&str>) -> String {
    let base = match status {
        StatusCode::UNAUTHORIZED => "GitLab authentication was rejected.".to_owned(),
        StatusCode::FORBIDDEN => "GitLab refused this operation for the configured account.".to_owned(),
        StatusCode::NOT_FOUND => "GitLab could not find this project or resource.".to_owned(),
        StatusCode::TOO_MANY_REQUESTS => "GitLab rate-limited this request; try again later.".to_owned(),
        _ => format!("GitLab returned HTTP {}.", status.as_u16()),
    };
    match reason.map(str::trim).filter(|reason| !reason.is_empty()) {
        Some(reason) => format!("{base} GitLab said: {}", bounded(reason, MAX_REASON_CHARS)),
        None => base,
    }
}

/// GitLab error bodies carry `message` as a string, an array, or an object of field arrays;
/// some endpoints use `error` instead. Extract a bounded, single-line reason.
fn extract_error_message(body: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let message = value.get("message").or_else(|| value.get("error"))?;
    let parts: Vec<String> = match message {
        Value::String(text) => vec![text.clone()],
        Value::Array(items) => items.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        Value::Object(fields) => fields
            .iter()
            .map(|(field, detail)| {
                let detail = match detail {
                    Value::Array(items) => items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                    Value::String(text) => text.clone(),
                    _ => String::new(),
                };
                if detail.is_empty() { field.clone() } else { format!("{field}: {detail}") }
            })
            .collect(),
        _ => return None,
    };
    let joined = parts.join("; ");
    let collapsed = joined.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then(|| bounded(&collapsed, MAX_REASON_CHARS))
}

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
            (host.to_owned(), crate::forge::without_git_suffix(path.trim_start_matches('/')).to_owned())
        } else if let Some(rest) = raw.strip_prefix("ssh://") {
            let url = Url::parse(&format!("ssh://{rest}")).ok()?;
            if url.username() != "git" || url.password().is_some() {
                return None;
            }
            (url.host_str()?.to_owned(), crate::forge::without_git_suffix(url.path().trim_start_matches('/')).to_owned())
        } else {
            let url = Url::parse(raw).ok()?;
            if url.scheme() != "https" || url.password().is_some() {
                return None;
            }
            (
                url[url::Position::BeforeHost..url::Position::AfterPort].to_owned(),
                crate::forge::without_git_suffix(url.path().trim_start_matches('/')).to_owned(),
            )
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let project_path = project_path.trim_matches('/');
        if host.contains(['@', '?', '#', '/', '\\'])
            || host.is_empty()
            || project_path.is_empty()
            || !project_path.split('/').all(valid_segment)
        {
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

pub(crate) fn is_gitlab_host(host: &str, configured: &str) -> bool {
    host == "gitlab.com" || configured.lines().any(|entry| entry.trim().eq_ignore_ascii_case(host))
}

/// The hostname part of a `host` or `host:port` value. Bracketed IPv6 keeps its brackets.
fn host_name(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split_once(']').map_or(host, |(name, _)| &host[..name.len() + 2]);
    }
    host.split_once(':').map_or(host, |(name, _)| name)
}

/// Resolve a parsed remote against the configured self-hosted hosts.
///
/// An SSH remote names only the hostname, so it cannot carry the port an instance
/// serves HTTPS on. When exactly one configured entry for that hostname carries a
/// port, that entry becomes the web and API host. Matching stays exact otherwise:
/// an HTTPS remote on another port, or two configured ports for one hostname,
/// resolves to nothing instead of guessing where credentials would go.
pub(crate) fn configured_remote(remote: Remote, configured: &str) -> Option<Remote> {
    if is_gitlab_host(&remote.host, configured) {
        return Some(remote);
    }
    if host_name(&remote.host) != remote.host {
        return None;
    }
    let mut adopted: Option<String> = None;
    for entry in configured.lines().map(str::trim).filter(|entry| !entry.is_empty()) {
        let Some((name, port)) = entry.rsplit_once(':') else { continue };
        if !name.eq_ignore_ascii_case(&remote.host) || port.parse::<u16>().is_err() {
            continue;
        }
        let entry = entry.to_ascii_lowercase();
        match &adopted {
            None => adopted = Some(entry),
            Some(known) if *known != entry => return None,
            Some(_) => {}
        }
    }
    let host = adopted?;
    let web_base = Url::parse(&format!("https://{host}/")).ok()?;
    let api_base = Url::parse(&format!("https://{host}/api/v4/")).ok()?;
    Some(Remote { host, web_base, api_base, ..remote })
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
    Ok(configured_remote(remote, &configured))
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
        Self::connect(cwd, remote).await.map(Some)
    }

    async fn connect(cwd: &Path, remote: Remote) -> Result<Self> {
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
        static HTTP: tokio::sync::OnceCell<Client> = tokio::sync::OnceCell::const_new();
        let client = HTTP
            .get_or_try_init(|| async {
                Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(20)).build()
            })
            .await
            .context("build GitLab HTTP client")?
            .clone();
        Ok(Self { remote, token, client })
    }

    async fn json(&self, method: Method, url: Url, body: Option<Value>) -> Result<Value> {
        self.json_with_headers(method, url, body).await.map(|(value, _)| value)
    }

    async fn json_with_headers(&self, method: Method, url: Url, body: Option<Value>) -> Result<(Value, HeaderMap)> {
        let (value, headers) = self.request_json(method, url, body).await?;
        Ok((value, headers))
    }

    /// Like `json`, but keeps the HTTP status and GitLab's reason for callers that react to them.
    async fn json_typed(&self, method: Method, url: Url, body: Option<Value>) -> std::result::Result<Value, ApiFailure> {
        self.request_json(method, url, body).await.map(|(value, _)| value)
    }

    async fn request_json(&self, method: Method, url: Url, body: Option<Value>) -> std::result::Result<(Value, HeaderMap), ApiFailure> {
        let mut request = self.client.request(method, url).bearer_auth(&self.token).header("Accept", "application/json");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| ApiFailure { status: StatusCode::BAD_GATEWAY, reason: Some(format!("request GitLab API: {error}")) })?;
        let status = response.status();
        if !status.is_success() {
            let bytes = read_capped(response, MAX_ERROR_BYTES).await;
            return Err(ApiFailure { status, reason: extract_error_message(&bytes) });
        }
        let headers = response.headers().clone();
        let bytes = read_bounded(response, MAX_RESPONSE_BYTES)
            .await
            .map_err(|error| ApiFailure { status: StatusCode::BAD_GATEWAY, reason: Some(error.to_string()) })?;
        let value = serde_json::from_slice(&bytes)
            .map_err(|error| ApiFailure { status: StatusCode::BAD_GATEWAY, reason: Some(format!("parse GitLab API response: {error}")) })?;
        Ok((value, headers))
    }

    /// Send a request whose success needs no JSON body (GitLab answers some actions with 202).
    async fn send_ok(&self, method: Method, url: Url, body: Option<Value>) -> std::result::Result<(), ApiFailure> {
        let mut request = self.client.request(method, url).bearer_auth(&self.token).header("Accept", "application/json");
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| ApiFailure { status: StatusCode::BAD_GATEWAY, reason: Some(format!("request GitLab API: {error}")) })?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let bytes = read_capped(response, MAX_ERROR_BYTES).await;
        Err(ApiFailure { status, reason: extract_error_message(&bytes) })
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
            let bytes = read_capped(response, MAX_ERROR_BYTES).await;
            return Err(ApiFailure { status, reason: extract_error_message(&bytes) }.into());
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

/// Read up to `limit` bytes, truncating instead of failing; error bodies only need a prefix.
async fn read_capped(mut response: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut bytes = Vec::new();
    while bytes.len() < limit {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let take = chunk.len().min(limit - bytes.len());
                bytes.extend_from_slice(&chunk[..take]);
            }
            _ => break,
        }
    }
    bytes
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

/// The signed-in account's numeric id on this host, cached per host and token
/// (`forge::cached_viewer`), so polling a detail does not ask every time. A
/// failed lookup answers `None` and only costs the pencil for authors.
async fn viewer_id(client: &ClientState) -> Option<String> {
    let key = crate::forge::viewer_key(&format!("gitlab:{}", client.remote.host), &client.token);
    let now = std::time::Instant::now();
    if let Some(id) = crate::forge::cached_viewer(&key, now) {
        return Some(id);
    }
    let url = client.remote.api_base.join("user").ok()?;
    let id = client.json(Method::GET, url, None).await.ok()?.get("id")?.as_u64()?.to_string();
    crate::forge::remember_viewer(key, id.clone(), now);
    Some(id)
}

/// Who may rename a merge request: anyone with merge access, and its author,
/// whom GitLab lets edit their own merge request whatever their role.
fn can_rename(value: &Value, can_merge: bool, viewer: Option<&str>) -> bool {
    let author = value.pointer("/author/id").and_then(Value::as_u64).map(|id| id.to_string());
    can_merge || viewer.is_some_and(|viewer| author.as_deref() == Some(viewer))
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

/// The project merge settings that decide what merging may offer.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ProjectSettings {
    /// merge | rebase_merge | ff
    merge_method: String,
    /// never | always | default_on | default_off
    squash_option: String,
    pipeline_required: bool,
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self { merge_method: "merge".into(), squash_option: "default_off".into(), pipeline_required: false }
    }
}

fn project_settings(value: &Value) -> ProjectSettings {
    let defaults = ProjectSettings::default();
    ProjectSettings {
        merge_method: value.get("merge_method").and_then(Value::as_str).unwrap_or(&defaults.merge_method).to_owned(),
        squash_option: value.get("squash_option").and_then(Value::as_str).unwrap_or(&defaults.squash_option).to_owned(),
        pipeline_required: value.get("only_allow_merge_if_pipeline_succeeds").and_then(Value::as_bool).unwrap_or(false),
    }
}

async fn fetch_project_settings(client: &ClientState) -> ProjectSettings {
    match client.json(Method::GET, client.project_endpoint(""), None).await {
        Ok(value) => project_settings(&value),
        Err(error) => {
            tracing::debug!(%error, "GitLab project settings unavailable; using merge defaults");
            ProjectSettings::default()
        }
    }
}

/// Merge methods this project allows for this merge request, in squash/merge/rebase order.
/// The merge request's own `squash_on_merge` already folds in branch-rule overrides.
fn merge_methods(settings: &ProjectSettings, mr: &Value) -> Vec<String> {
    let squash = mr.get("squash").and_then(Value::as_bool);
    let squash_on_merge = mr.get("squash_on_merge").and_then(Value::as_bool);
    let squash_required = settings.squash_option == "always" || (squash == Some(false) && squash_on_merge == Some(true));
    let squash_forbidden = settings.squash_option == "never" || (squash == Some(true) && squash_on_merge == Some(false));
    let plain = if settings.merge_method == "rebase_merge" { "rebase" } else { "merge" };
    if squash_required {
        vec!["squash".into()]
    } else if squash_forbidden {
        vec![plain.into()]
    } else {
        vec!["squash".into(), plain.into()]
    }
}

fn resolve_method<'a>(requested: Option<&'a str>, methods: &'a [String]) -> Result<&'a str> {
    match requested {
        Some(method) if methods.iter().any(|allowed| allowed == method) => Ok(method),
        Some(method) => bail!("This project does not allow the {method} merge method; it allows {}.", methods.join(", ")),
        None => Ok(methods.first().map(String::as_str).unwrap_or("squash")),
    }
}

fn detailed_status(value: &Value) -> Option<&str> {
    value.get("detailed_merge_status").and_then(Value::as_str)
}

fn merge_state(value: &Value, pipeline_required: bool) -> Option<String> {
    Some(
        match detailed_status(value)? {
            "mergeable" => "CLEAN",
            "conflict" => "DIRTY",
            "need_rebase" => "BEHIND",
            "draft_status" => "DRAFT",
            "checking" | "unchecked" | "preparing" | "approvals_syncing" => return None,
            // A running pipeline only blocks when the project requires it to succeed.
            "ci_still_running" if !pipeline_required => "UNSTABLE",
            _ => "BLOCKED",
        }
        .into(),
    )
}

/// Blockers the shared verdict cannot derive from checks or reviews, named for the verdict card.
/// Unknown statuses stay blocked with the raw status named.
fn merge_blockers(value: &Value) -> Vec<String> {
    match detailed_status(value) {
        Some("discussions_not_resolved") => vec!["discussions".into()],
        Some("blocked_status") => vec!["blocked_by_mr".into()],
        Some("external_checks_failed" | "status_checks_must_pass" | "pre_merge_checks_failed") => vec!["external_checks".into()],
        Some("ci_must_pass") => vec!["pipeline".into()],
        Some(
            "mergeable" | "conflict" | "need_rebase" | "draft_status" | "checking" | "unchecked" | "preparing" | "approvals_syncing"
            | "ci_still_running" | "requested_changes",
        ) => Vec::new(),
        Some(raw) => vec![format!("provider_status:{raw}")],
        None => Vec::new(),
    }
}

/// Whether GitLab would merge this head right now.
fn mergeable_now(value: &Value, pipeline_required: bool) -> bool {
    match detailed_status(value) {
        Some("mergeable") => true,
        Some("ci_still_running") => !pipeline_required,
        _ => false,
    }
}

fn parse_mr(remote: &Remote, value: &Value, settings: &ProjectSettings) -> Option<PullRequest> {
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
        review_decision: (detailed_status(value) == Some("requested_changes")).then(|| "CHANGES_REQUESTED".to_owned()),
        mergeable: value.get("merge_status").and_then(Value::as_str).map(|s| s.to_ascii_uppercase()),
        merge_state_status: merge_state(value, settings.pipeline_required),
        auto_merge: (value.get("merge_when_pipeline_succeeds").and_then(Value::as_bool) == Some(true)).then(|| PrAutoMerge {
            enabled_by: value.pointer("/merge_user/username").and_then(Value::as_str).map(str::to_owned),
            merge_method: if value.get("squash_on_merge").and_then(Value::as_bool).unwrap_or(false) {
                "squash".into()
            } else {
                "merge".into()
            },
        }),
        merge_queue: None,
        labels: labels(value),
        checks_summary: pipeline_summary(value.get("head_pipeline")),
        repo: None,
    })
}

pub(crate) async fn branch_pr(cwd: &Path, remote: Remote, branch: &str) -> Result<Option<PullRequest>> {
    let client = ClientState::connect(cwd, remote).await?;
    let mut url = client.project_endpoint("merge_requests");
    url.query_pairs_mut().append_pair("state", "opened").append_pair("source_branch", branch).append_pair("per_page", "10");
    let value = client.json(Method::GET, url, None).await?;
    Ok(value
        .as_array()
        .into_iter()
        .flatten()
        .find(|mr| mr.get("source_project_id") == mr.get("target_project_id"))
        .and_then(|mr| parse_mr(&client.remote, mr, &ProjectSettings::default())))
}

pub(crate) async fn pr_list(cwd: &Path, remote: Remote, state: &str, limit: u32) -> Result<Vec<PullRequest>> {
    let client = ClientState::connect(cwd, remote).await?;
    ensure!(["open", "closed", "merged", "all"].contains(&state), "Choose open, closed, merged or all merge requests.");
    let mut url = client.project_endpoint("merge_requests");
    url.query_pairs_mut()
        .append_pair("state", gitlab_state(state))
        .append_pair("per_page", &limit.clamp(1, 100).to_string())
        .append_pair("order_by", "updated_at")
        .append_pair("sort", "desc");
    let (value, settings) = tokio::join!(client.json(Method::GET, url, None), fetch_project_settings(&client));
    let value = value?;
    Ok(value.as_array().into_iter().flatten().filter_map(|mr| parse_mr(&client.remote, mr, &settings)).collect())
}

fn pipeline_check(value: &Value, pipeline_required: bool) -> Option<PrCheck> {
    let pipeline = value.get("head_pipeline")?;
    let (status, conclusion) = check_state(pipeline.get("status")?.as_str()?)?;
    let merge_status = detailed_status(value);
    Some(PrCheck {
        name: "GitLab CI".into(),
        status: status.into(),
        conclusion: conclusion.into(),
        url: text(pipeline, "web_url"),
        allow_failure: false,
        is_required: Some(
            pipeline_required
                || matches!(
                    merge_status,
                    Some("ci_must_pass" | "external_checks_failed" | "status_checks_must_pass" | "pre_merge_checks_failed")
                ),
        ),
        workflow_name: Some("GitLab CI".into()),
        started_at: None,
        completed_at: None,
    })
}

/// One pipeline job as a merge-request check. A job GitLab marked allowed to fail keeps its
/// raw conclusion, but is never required: the shared checks folding reads `allow_failure`
/// and counts a failed or canceled result as non-blocking instead of a failed check.
/// Requiredness comes only from GitLab's own flag, never from the job name or stage.
/// An external job's details page, from the commit status its system posted. Only
/// http(s) counts: the URL is set outside GitLab and ends up opened from the UI.
fn external_url(value: &Value) -> Option<String> {
    let raw = value.get("target_url").and_then(Value::as_str)?.trim();
    let url = Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| raw.to_owned())
}

fn job_check(job: &Value) -> Option<PrCheck> {
    let (status, conclusion) = check_state(job.get("status")?.as_str()?)?;
    let allow_failure = job.get("allow_failure").and_then(Value::as_bool).unwrap_or_default();
    Some(PrCheck {
        name: text(job, "name"),
        status: status.into(),
        conclusion: conclusion.into(),
        // An external job links to where it ran, not to its internal GitLab page.
        url: external_url(job).unwrap_or_else(|| text(job, "web_url")),
        is_required: allow_failure.then_some(false),
        allow_failure,
        workflow_name: Some("GitLab CI".into()),
        started_at: job.get("started_at").and_then(Value::as_str).map(str::to_owned),
        completed_at: job.get("finished_at").and_then(Value::as_str).map(str::to_owned),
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

pub(crate) async fn pr_detail(cwd: &Path, remote: Remote, number: u64) -> Result<PrDetailResult> {
    ensure!(number > 0, "Choose a merge request number greater than zero.");
    let client = ClientState::connect(cwd, remote).await?;
    let (value, settings, commits, viewer) = tokio::join!(
        client.json(Method::GET, client.project_endpoint(&format!("merge_requests/{number}")), None),
        fetch_project_settings(&client),
        client.page(client.project_endpoint(&format!("merge_requests/{number}/commits")), 1, 1),
        viewer_id(&client)
    );
    let value = value?;
    let pull_request = parse_mr(&client.remote, &value, &settings).context("GitLab returned an invalid merge request")?;
    let can_merge = value.pointer("/user/can_merge").and_then(Value::as_bool).unwrap_or(false);
    let armed = value.get("merge_when_pipeline_succeeds").and_then(Value::as_bool) == Some(true);
    let open = pull_request.state == "OPEN" && !pull_request.is_draft;
    let head_sha = text(&value, "sha");
    let comment_count = value.get("user_notes_count").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
    let timeline_counts = commits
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
        checks: pipeline_check(&value, settings.pipeline_required).into_iter().collect(),
        changed_files: value.get("changes_count").and_then(Value::as_str).and_then(|s| s.parse().ok()).unwrap_or(0),
        merge_state_status: merge_state(&value, settings.pipeline_required),
        reviews: Vec::new(),
        comment_count,
        merged_at: time(&value, "merged_at"),
        merged_by: value.pointer("/merge_user/username").and_then(Value::as_str).map(str::to_owned),
        closed_at: time(&value, "closed_at"),
        assignees: people(&value),
        viewer: Some(PrViewer {
            can_merge,
            can_merge_as_admin: false,
            can_update_branch: can_merge && open,
            can_enable_auto_merge: can_merge && open,
            can_disable_auto_merge: armed && can_merge,
            can_mark_ready: true,
            can_rename: can_rename(&value, can_merge, viewer.as_deref()),
            merge_methods: merge_methods(&settings, &value),
            // Approval is not exposed for merge requests yet: no header action.
            login: None,
            is_author: false,
            can_approve: false,
            approval_counts: false,
            review_state: None,
            review_commit: None,
        }),
        behind_by: None,
        checks_truncated: false,
        timeline_counts,
        merge_blockers: merge_blockers(&value),
        reviews_truncated: false,
        merge_queue_required: false,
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
    let generated = koko_git::generated::is_generated(&path, old_path.as_deref(), Some(&patch));
    Some(PrFile { path, old_path, status: status.into(), additions, deletions, patch, patch_truncated, sha: None, generated })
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

pub(crate) async fn pr_page(cwd: &Path, remote: Remote, p: &PrPageParams) -> Result<PrPageResult> {
    let page_number = match (p.kind, p.cursor.as_deref()) {
        (PrPageKind::Timeline, Some(cursor)) => cursor.parse().context("Invalid GitLab timeline cursor")?,
        _ => p.page,
    };
    ensure!(p.number > 0 && (1..=1000).contains(&page_number), "Choose a valid merge request page.");
    let client = ClientState::connect(cwd, remote).await?;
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
                result.checks = page.rows.iter().filter_map(job_check).collect();
                // External jobs ride the first page only, so paging never repeats them.
                if page_number == 1 {
                    let known: std::collections::HashSet<u64> =
                        page.rows.iter().filter_map(|row| row.get("id").and_then(Value::as_u64)).collect();
                    result.checks.extend(
                        external_statuses(&client, &text(&detail, "sha"), id)
                            .await?
                            .iter()
                            .filter(|row| row.get("id").and_then(Value::as_u64).is_none_or(|job_id| !known.contains(&job_id)))
                            .filter_map(job_check),
                    );
                }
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

/// One merge request that will close an issue when it merges, in the shared linked
/// shape. GitLab states map onto the shared words; anything else stays as reported.
fn parse_closing_mr(value: &Value) -> Option<IssueLinkedPull> {
    Some(IssueLinkedPull {
        number: value.get("iid")?.as_u64()?,
        title: text(value, "title"),
        url: text(value, "web_url"),
        state: match value.get("state").and_then(Value::as_str) {
            Some("opened") => "OPEN".into(),
            Some(state) => state.to_ascii_uppercase(),
            None => String::new(),
        },
    })
}

pub(crate) async fn issue_detail(cwd: &Path, number: u64) -> Result<IssueDetailResult> {
    ensure!(number > 0, "Choose an issue number greater than zero.");
    let client = ClientState::open(cwd).await?.context("not a GitLab remote")?;
    let value = client.json(Method::GET, client.project_endpoint(&format!("issues/{number}")), None).await?;
    let mut issue = parse_issue(&client.remote, &value).context("GitLab returned an invalid issue")?;
    // The merge requests that close this issue, capped like the GitHub read. Best
    // effort: an instance that cannot answer still shows the issue and its notes.
    let mut pull_requests: Vec<IssueLinkedPull> = Vec::new();
    if let Ok(page) = client.page(client.project_endpoint(&format!("issues/{number}/closed_by")), 1, 10).await {
        for mr in page.rows.iter().filter_map(parse_closing_mr) {
            if !pull_requests.iter().any(|known| known.number == mr.number) {
                pull_requests.push(mr);
            }
        }
    }
    issue.linked_pull_requests = pull_requests.iter().map(|mr| mr.number).collect();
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
        pull_requests,
    })
}

pub(crate) async fn pr_create(cwd: &Path, remote: Remote, title: &str, body: &str, base: &str, draft: bool) -> Result<PullRequest> {
    ensure!(!title.trim().is_empty(), "Write a merge request title first.");
    let client = ClientState::connect(cwd, remote).await?;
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
    parse_mr(&client.remote, &value, &ProjectSettings::default()).context("GitLab created the merge request, but its response was invalid")
}

#[derive(Debug, PartialEq, Eq)]
enum MergeRetry {
    Retry,
    HeadMoved,
    Surface,
}

/// Decide what a refused merge means after re-reading the merge request. A merge is only
/// retried when the refusal looks like a mergeability recheck, the head is still the one
/// that was confirmed, and GitLab now reports the head mergeable.
fn merge_retry_decision(
    status: StatusCode,
    reason: Option<&str>,
    fresh: &Value,
    confirmed_sha: &str,
    pipeline_required: bool,
) -> MergeRetry {
    if text(fresh, "sha") != confirmed_sha {
        return MergeRetry::HeadMoved;
    }
    let rechecking = matches!(status, StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_ACCEPTABLE)
        || reason.is_some_and(|reason| {
            let reason = reason.to_ascii_lowercase();
            reason.contains("mergeab") || reason.contains("being checked") || reason.contains("recheck")
        });
    if rechecking && mergeable_now(fresh, pipeline_required) { MergeRetry::Retry } else { MergeRetry::Surface }
}

async fn fetch_mr(client: &ClientState, number: u64) -> Result<Value> {
    client.json(Method::GET, client.project_endpoint(&format!("merge_requests/{number}")), None).await
}

fn ensure_confirmed_head(mr: &Value, confirmed_sha: &str) -> Result<()> {
    ensure!(
        text(mr, "sha") == confirmed_sha,
        "The merge request head moved since you confirmed it. Refresh the merge request and try again."
    );
    Ok(())
}

async fn merge_mr(client: &ClientState, p: &PrActionParams, auto_merge: bool) -> Result<()> {
    ensure!(!p.head_sha.trim().is_empty(), "Refresh this merge request before merging.");
    ensure!(!p.admin, "GitLab merges use the project's configured merge rules.");
    let (mr, settings) = tokio::join!(fetch_mr(client, p.number), fetch_project_settings(client));
    let mr = mr?;
    ensure_confirmed_head(&mr, &p.head_sha)?;
    let methods = merge_methods(&settings, &mr);
    let method = resolve_method(p.merge_method.as_deref(), &methods)?.to_owned();
    let body = serde_json::json!({ "squash": method == "squash", "sha": p.head_sha, "auto_merge": auto_merge });
    let endpoint = client.project_endpoint(&format!("merge_requests/{}/merge", p.number));
    match client.json_typed(Method::PUT, endpoint.clone(), Some(body.clone())).await {
        Ok(_) => Ok(()),
        Err(failure) if !auto_merge => {
            // GitLab refuses merges while it rechecks mergeability; re-read once and retry
            // only when the confirmed head is still current and now mergeable.
            let fresh = fetch_mr(client, p.number).await?;
            match merge_retry_decision(failure.status, failure.reason.as_deref(), &fresh, &p.head_sha, settings.pipeline_required) {
                MergeRetry::Retry => client.json(Method::PUT, endpoint, Some(body)).await.map(|_| ()),
                MergeRetry::HeadMoved => {
                    bail!("The merge request head moved since you confirmed it. Refresh the merge request and try again.")
                }
                MergeRetry::Surface => Err(failure.into()),
            }
        }
        Err(failure) => Err(failure.into()),
    }
}

pub(crate) async fn pr_action(cwd: &Path, remote: Remote, p: &PrActionParams) -> Result<()> {
    let client = ClientState::connect(cwd, remote).await?;
    match p.action {
        PrActionKind::Comment => {
            ensure!(p.inline_comments.is_empty(), "GitLab inline reviews must be submitted in the browser.");
            ensure!(!p.body.trim().is_empty(), "Write the comment first.");
            client
                .json(
                    Method::POST,
                    client.project_endpoint(&format!("merge_requests/{}/notes", p.number)),
                    Some(serde_json::json!({ "body": p.body })),
                )
                .await?;
        }
        PrActionKind::Merge => merge_mr(&client, p, false).await?,
        PrActionKind::EnableAutoMerge => merge_mr(&client, p, true).await?,
        PrActionKind::DisableAutoMerge => {
            let cancel = client
                .send_ok(
                    Method::POST,
                    client.project_endpoint(&format!("merge_requests/{}/cancel_merge_when_pipeline_succeeds", p.number)),
                    None,
                )
                .await;
            match cancel {
                Ok(()) => {}
                Err(failure) if failure.status == StatusCode::NOT_FOUND => {
                    // Older GitLab versions have no cancel endpoint; clearing the flag on the
                    // merge request is the fallback, verified by the re-read below.
                    client
                        .json(
                            Method::PUT,
                            client.project_endpoint(&format!("merge_requests/{}", p.number)),
                            Some(serde_json::json!({ "merge_when_pipeline_succeeds": false })),
                        )
                        .await?;
                }
                Err(failure) => return Err(failure.into()),
            }
            let fresh = fetch_mr(&client, p.number).await?;
            ensure!(
                fresh.get("merge_when_pipeline_succeeds").and_then(Value::as_bool) != Some(true),
                "GitLab still reports merge-when-pipeline-succeeds armed; cancel it in GitLab."
            );
        }
        PrActionKind::UpdateBranch => {
            ensure!(!p.head_sha.trim().is_empty(), "Refresh this merge request before updating its branch.");
            let mr = fetch_mr(&client, p.number).await?;
            ensure_confirmed_head(&mr, &p.head_sha)?;
            client.send_ok(Method::PUT, client.project_endpoint(&format!("merge_requests/{}/rebase", p.number)), None).await?;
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
        PrActionKind::Rename => {
            // GitLab's title limit is 255 characters; the title rides in the
            // request body and a refusal must not quote it back.
            let title = crate::forge::rename_title(p.title.as_deref(), 255, "merge request")?;
            client
                .json(
                    Method::PUT,
                    client.project_endpoint(&format!("merge_requests/{}", p.number)),
                    Some(serde_json::json!({ "title": title })),
                )
                .await
                .map_err(|error| anyhow::anyhow!(crate::forge::without_title(&error.to_string(), &title)))?;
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
    let known: std::collections::HashSet<u64> = jobs.iter().map(|job| job.id).collect();
    jobs.extend(
        external_statuses(&client, &run.head_sha, run_id)
            .await?
            .iter()
            .filter_map(parse_external_job)
            .filter(|job| !known.contains(&job.id)),
    );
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

/// External jobs on one pipeline: commit statuses an outside system posted, which the
/// pipeline jobs endpoint does not return. A status counts only when it belongs to this
/// pipeline and carries an external details URL, so plain builds stay out.
async fn external_statuses(client: &ClientState, sha: &str, pipeline_id: u64) -> Result<Vec<Value>> {
    if sha.is_empty() {
        return Ok(Vec::new());
    }
    let url = client.project_endpoint(&format!("repository/commits/{sha}/statuses"));
    let mut statuses = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for page in 1.. {
        let next = client.page(url.clone(), page, 100).await?;
        let rows = next.rows.len();
        statuses.extend(next.rows.into_iter().filter(|row| {
            row.get("pipeline_id").and_then(Value::as_u64) == Some(pipeline_id)
                && external_url(row).is_some()
                && row.get("id").and_then(Value::as_u64).is_some_and(|id| ids.insert(id))
        }));
        if !next.has_more {
            break;
        }
        ensure!(rows > 0, "GitLab returned an empty commit status page.");
    }
    Ok(statuses)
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
    let external = external_url(value);
    Some(WorkflowJob {
        id,
        name: text(value, "name"),
        status: status.into(),
        conclusion: conclusion.into(),
        started_at: value.get("started_at").and_then(Value::as_str).map(str::to_owned),
        completed_at: value.get("finished_at").and_then(Value::as_str).map(str::to_owned),
        url: external.clone().unwrap_or_else(|| text(value, "web_url")),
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
        external_url: external,
    })
}

/// One external commit status as a pipeline job, in GitLab's own `external` stage.
fn parse_external_job(value: &Value) -> Option<WorkflowJob> {
    let mut job = parse_job(value, false)?;
    job.stage = Some("external".into());
    Some(job)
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
        // A project named with the suffix itself keeps it: only the clone suffix comes off.
        let named = Remote::parse("git@gitlab.example.com:platform/tools/koko.git.git").unwrap();
        assert_eq!(named.project_path, "platform/tools/koko.git");
    }

    #[test]
    fn ssh_remotes_adopt_the_configured_https_port() {
        // An SSH remote cannot name the HTTPS port, so the one configured
        // host:port entry for its hostname becomes the web and API host.
        for url in ["git@code.example.org:platform/tools/koko.git", "ssh://git@code.example.org:2222/platform/tools/koko.git"] {
            let remote = configured_remote(Remote::parse(url).unwrap(), "code.example.org:8443").unwrap();
            assert_eq!(remote.host, "code.example.org:8443", "{url}");
            assert_eq!(remote.api_base.as_str(), "https://code.example.org:8443/api/v4/", "{url}");
            assert_eq!(remote.merge_request_url(7), "https://code.example.org:8443/platform/tools/koko/-/merge_requests/7", "{url}");
        }
        // Exact matches keep working, case included, and duplicates agree.
        let https = Remote::parse("https://code.example.org:8443/a/b.git").unwrap();
        assert_eq!(configured_remote(https.clone(), "CODE.example.org:8443\ncode.example.org:8443"), Some(https));
        // No guessing: another port, two configured ports, a bare entry for a
        // ported HTTPS remote, and a bad port all resolve to nothing.
        let ssh = || Remote::parse("git@code.example.org:a/b.git").unwrap();
        assert!(configured_remote(ssh(), "other.example.org:8443").is_none());
        assert!(configured_remote(ssh(), "code.example.org:8443\ncode.example.org:9443").is_none());
        assert!(configured_remote(ssh(), "code.example.org:https").is_none());
        let ported = Remote::parse("https://code.example.org:9443/a/b.git").unwrap();
        assert!(configured_remote(ported, "code.example.org").is_none());
        assert!(configured_remote(ssh(), "").is_none());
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
            assert!(pipeline_check(&absent, true).is_none());
            assert!(pipeline_summary(absent.get("head_pipeline")).is_none());
        }
        for status in ["manual", "skipped", "success", "failed", "canceled"] {
            let detail = serde_json::json!({"head_pipeline": {"status": status}});
            assert_eq!(pipeline_check(&detail, true).unwrap().status, "COMPLETED");
            assert_eq!(pipeline_summary(detail.get("head_pipeline")).unwrap().pending, 0);
        }
        let active = serde_json::json!({"detailed_merge_status": "ci_still_running", "head_pipeline": {"status": "running"}});
        assert_eq!(pipeline_check(&active, true).unwrap().is_required, Some(true));
        assert_eq!(pipeline_check(&active, false).unwrap().is_required, Some(false));
        assert_eq!(pipeline_summary(active.get("head_pipeline")).unwrap().pending, 1);
        assert_eq!(merge_state(&active, true).as_deref(), Some("BLOCKED"));
        assert_eq!(merge_state(&active, false).as_deref(), Some("UNSTABLE"));
        assert_eq!(merge_state(&serde_json::json!({"detailed_merge_status": "conflict"}), false).as_deref(), Some("DIRTY"));
    }

    #[test]
    fn maps_detailed_merge_statuses_to_precise_states_and_blockers() {
        let state = |status: &str, required: bool| merge_state(&serde_json::json!({"detailed_merge_status": status}), required);
        assert_eq!(state("mergeable", false).as_deref(), Some("CLEAN"));
        assert_eq!(state("need_rebase", false).as_deref(), Some("BEHIND"));
        assert_eq!(state("draft_status", false).as_deref(), Some("DRAFT"));
        for unsettled in ["checking", "unchecked", "preparing", "approvals_syncing"] {
            assert_eq!(state(unsettled, false), None, "{unsettled}");
        }
        for blocked in [
            "ci_must_pass",
            "discussions_not_resolved",
            "blocked_status",
            "requested_changes",
            "external_checks_failed",
            "status_checks_must_pass",
            "pre_merge_checks_failed",
            "merge_time",
            "broken_status",
            "locked_paths",
            "locked_lfs_files",
            "jira_association_missing",
            "security_policy_violations",
            "some_future_status",
        ] {
            assert_eq!(state(blocked, false).as_deref(), Some("BLOCKED"), "{blocked}");
        }
        let blockers = |status: &str| merge_blockers(&serde_json::json!({"detailed_merge_status": status}));
        assert_eq!(blockers("discussions_not_resolved"), ["discussions"]);
        assert_eq!(blockers("blocked_status"), ["blocked_by_mr"]);
        assert_eq!(blockers("external_checks_failed"), ["external_checks"]);
        assert_eq!(blockers("status_checks_must_pass"), ["external_checks"]);
        assert_eq!(blockers("pre_merge_checks_failed"), ["external_checks"]);
        assert_eq!(blockers("locked_paths"), ["provider_status:locked_paths"]);
        assert_eq!(blockers("some_future_status"), ["provider_status:some_future_status"]);
        assert_eq!(blockers("ci_must_pass"), ["pipeline"]);
        for quiet in ["mergeable", "conflict", "need_rebase", "ci_still_running", "requested_changes", "checking"] {
            assert!(blockers(quiet).is_empty(), "{quiet}");
        }
        assert!(merge_blockers(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn extracts_gitlab_error_reasons() {
        assert_eq!(extract_error_message(br#"{"message":"405 Method Not Allowed"}"#).as_deref(), Some("405 Method Not Allowed"));
        assert_eq!(
            extract_error_message(br#"{"message":{"sha":["does not match the head"]}}"#).as_deref(),
            Some("sha: does not match the head")
        );
        assert_eq!(extract_error_message(br#"{"message":["one","two"]}"#).as_deref(), Some("one; two"));
        assert_eq!(extract_error_message(br#"{"error":"invalid_token"}"#).as_deref(), Some("invalid_token"));
        assert_eq!(extract_error_message(b"not json"), None);
        assert_eq!(extract_error_message(br#"{"other":true}"#), None);
        let long = format!(r#"{{"message":"{}"}}"#, "x".repeat(1000));
        assert_eq!(extract_error_message(long.as_bytes()).unwrap().chars().count(), MAX_REASON_CHARS);
        assert_eq!(
            api_error_text(StatusCode::METHOD_NOT_ALLOWED, Some("mergeability is being checked")),
            "GitLab returned HTTP 405. GitLab said: mergeability is being checked"
        );
        assert_eq!(api_error_text(StatusCode::FORBIDDEN, None), "GitLab refused this operation for the configured account.");
    }

    #[test]
    fn merge_methods_follow_project_settings() {
        let settings = |method: &str, squash: &str| ProjectSettings {
            merge_method: method.into(),
            squash_option: squash.into(),
            pipeline_required: false,
        };
        let mr = serde_json::json!({});
        assert_eq!(merge_methods(&settings("merge", "default_off"), &mr), ["squash", "merge"]);
        assert_eq!(merge_methods(&settings("merge", "default_on"), &mr), ["squash", "merge"]);
        assert_eq!(merge_methods(&settings("merge", "never"), &mr), ["merge"]);
        assert_eq!(merge_methods(&settings("merge", "always"), &mr), ["squash"]);
        assert_eq!(merge_methods(&settings("rebase_merge", "default_off"), &mr), ["squash", "rebase"]);
        assert_eq!(merge_methods(&settings("ff", "never"), &mr), ["merge"]);
        // Branch-rule overrides arrive through the merge request's squash_on_merge.
        let required = serde_json::json!({"squash": false, "squash_on_merge": true});
        assert_eq!(merge_methods(&settings("merge", "default_off"), &required), ["squash"]);
        let forbidden = serde_json::json!({"squash": true, "squash_on_merge": false});
        assert_eq!(merge_methods(&settings("merge", "default_on"), &forbidden), ["merge"]);
        assert_eq!(resolve_method(None, &["merge".into()]).unwrap(), "merge");
        assert_eq!(resolve_method(Some("squash"), &["squash".into(), "merge".into()]).unwrap(), "squash");
        assert!(resolve_method(Some("squash"), &["merge".into()]).is_err());
    }

    #[test]
    fn merge_retry_only_retries_the_confirmed_head_after_a_recheck() {
        let fresh = |status: &str, sha: &str| serde_json::json!({"detailed_merge_status": status, "sha": sha});
        assert_eq!(merge_retry_decision(StatusCode::METHOD_NOT_ALLOWED, None, &fresh("mergeable", "abc"), "abc", false), MergeRetry::Retry);
        assert_eq!(merge_retry_decision(StatusCode::NOT_ACCEPTABLE, None, &fresh("mergeable", "def"), "abc", false), MergeRetry::HeadMoved);
        assert_eq!(
            merge_retry_decision(StatusCode::METHOD_NOT_ALLOWED, None, &fresh("discussions_not_resolved", "abc"), "abc", false),
            MergeRetry::Surface
        );
        assert_eq!(
            merge_retry_decision(StatusCode::FORBIDDEN, Some("not allowed"), &fresh("mergeable", "abc"), "abc", false),
            MergeRetry::Surface
        );
        assert_eq!(
            merge_retry_decision(
                StatusCode::CONFLICT,
                Some("Mergeability is being checked, try again"),
                &fresh("ci_still_running", "abc"),
                "abc",
                false
            ),
            MergeRetry::Retry
        );
        assert_eq!(
            merge_retry_decision(
                StatusCode::CONFLICT,
                Some("Mergeability is being checked, try again"),
                &fresh("ci_still_running", "abc"),
                "abc",
                true
            ),
            MergeRetry::Surface
        );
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
                "head_pipeline": {"status": "failed", "web_url": "https://gitlab.com/a/b/-/pipelines/8"},
                "detailed_merge_status": "requested_changes",
                "merge_when_pipeline_succeeds": true, "merge_user": {"username": "ana"}, "squash_on_merge": true
            }),
            &ProjectSettings::default(),
        )
        .unwrap();
        assert_eq!(mr.review_decision.as_deref(), Some("CHANGES_REQUESTED"));
        assert_eq!(
            mr.auto_merge.as_ref().map(|auto| (auto.enabled_by.as_deref(), auto.merge_method.as_str())),
            Some((Some("ana"), "squash"))
        );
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
    fn allowed_to_fail_jobs_never_become_required_checks() {
        let job = |status: &str, allow_failure: bool| {
            job_check(&serde_json::json!({
                "name": "optional-lint", "status": status, "allow_failure": allow_failure,
                "web_url": "https://gitlab.example.com/a/b/-/jobs/4",
                "started_at": "2026-12-09T01:00:00Z", "finished_at": "2026-12-09T01:02:00Z"
            }))
            .unwrap()
        };
        // Required jobs keep today's behavior, including when GitLab omits the flag.
        let required_failed = job("failed", false);
        assert_eq!((required_failed.status.as_str(), required_failed.conclusion.as_str()), ("COMPLETED", "FAILURE"));
        assert!(!required_failed.allow_failure);
        assert_eq!(required_failed.is_required, None);
        let required_canceled = job("canceled", false);
        assert_eq!(required_canceled.conclusion, "CANCELLED");
        assert!(!required_canceled.allow_failure);
        assert_eq!(required_canceled.is_required, None);
        let unflagged = job_check(&serde_json::json!({"name": "tests", "status": "failed"})).unwrap();
        assert!(!unflagged.allow_failure && unflagged.is_required.is_none());
        // Allowed-to-fail jobs keep their raw conclusion but are marked non-blocking.
        for (status, conclusion) in [("failed", "FAILURE"), ("canceled", "CANCELLED")] {
            let check = job(status, true);
            assert_eq!(check.conclusion, conclusion, "{status}");
            assert!(check.allow_failure, "{status}");
            assert_eq!(check.is_required, Some(false), "{status}");
            assert_eq!(check.workflow_name.as_deref(), Some("GitLab CI"));
        }
        // A passing or running allowed-to-fail job is still not required.
        assert_eq!(job("success", true).is_required, Some(false));
        assert_eq!(job("running", true).is_required, Some(false));
        // Mixed pipeline: only the required failure may fail the checks.
        let checks = [job("success", false), job("failed", true), job("canceled", true), job("failed", false)];
        let blocking_failures =
            checks.iter().filter(|check| !check.allow_failure && ["FAILURE", "CANCELLED"].contains(&check.conclusion.as_str())).count();
        assert_eq!(blocking_failures, 1);
        let optional_failures = checks.iter().filter(|check| check.allow_failure).count();
        assert_eq!(optional_failures, 2);
    }

    #[test]
    fn closing_merge_requests_map_to_the_shared_linked_shape() {
        for (raw, state) in [("opened", "OPEN"), ("merged", "MERGED"), ("closed", "CLOSED")] {
            let mr = parse_closing_mr(&serde_json::json!({
                "iid": 7, "title": "Fix it", "state": raw,
                "web_url": "https://gitlab.example.com/a/b/-/merge_requests/7"
            }))
            .unwrap();
            assert_eq!((mr.number, mr.title.as_str(), mr.state.as_str()), (7, "Fix it", state));
            assert_eq!(mr.url, "https://gitlab.example.com/a/b/-/merge_requests/7");
        }
        assert!(parse_closing_mr(&serde_json::json!({"title": "No number"})).is_none());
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

    #[test]
    fn external_jobs_link_to_their_external_details_page() {
        let status = serde_json::json!({
            "id": 9, "name": "jenkins/build", "status": "failed", "pipeline_id": 3,
            "target_url": "https://ci.example.com/job/build/9",
            "web_url": "https://gitlab.example.com/a/b/-/jobs/9",
            "started_at": "2026-12-25T10:00:00Z", "finished_at": "2026-12-25T10:02:00Z"
        });
        let job = parse_external_job(&status).unwrap();
        assert_eq!(job.stage.as_deref(), Some("external"));
        assert_eq!(job.url, "https://ci.example.com/job/build/9");
        assert_eq!(job.external_url.as_deref(), Some("https://ci.example.com/job/build/9"));
        let check = job_check(&status).unwrap();
        assert_eq!(check.url, "https://ci.example.com/job/build/9");
        assert_eq!(check.conclusion, "FAILURE");
        // A target that is not http(s) never becomes the link; the internal page stays.
        let mut unsafe_target = status.clone();
        unsafe_target["target_url"] = serde_json::json!("javascript:alert(1)");
        assert_eq!(external_url(&unsafe_target), None);
        assert_eq!(parse_external_job(&unsafe_target).unwrap().url, "https://gitlab.example.com/a/b/-/jobs/9");
        assert_eq!(job_check(&unsafe_target).unwrap().url, "https://gitlab.example.com/a/b/-/jobs/9");
        // Plain jobs keep their internal link and carry no external URL.
        let plain = parse_job(
            &serde_json::json!({"id": 4, "name": "test", "status": "success", "web_url": "https://gitlab.example.com/a/b/-/jobs/4"}),
            false,
        )
        .unwrap();
        assert_eq!(plain.url, "https://gitlab.example.com/a/b/-/jobs/4");
        assert_eq!(plain.external_url, None);
    }

    #[test]
    fn merge_access_or_authorship_shows_the_rename_pencil() {
        let mr = serde_json::json!({ "author": { "id": 7, "username": "ada" } });
        assert!(can_rename(&mr, true, None), "merge access alone");
        assert!(can_rename(&mr, false, Some("7")), "the author without merge access");
        assert!(!can_rename(&mr, false, Some("8")), "another read-only viewer");
        assert!(!can_rename(&mr, false, None), "unknown viewer: no pencil");
        assert!(!can_rename(&serde_json::json!({}), false, Some("7")), "no author recorded");
    }
}
