//! Select the provider before probing a CLI or asking for credentials.
use crate::{bitbucket, github, gitlab};
use anyhow::{Result, bail, ensure};
use koko_protocol::methods::*;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a host's answer to "who is signed in" is reused. Detail reads poll
/// (a followed pull request reads every minute), and the signed-in account
/// changes only when its credential does, which also changes the cache key.
const VIEWER_TTL: Duration = Duration::from_secs(30 * 60);

/// The signed-in account's id per host and credential, so a detail read asks
/// the host once instead of on every read. Keyed by a hash of the credential,
/// never the credential itself; a failed lookup is not cached.
static VIEWERS: Mutex<Option<HashMap<String, (String, Instant)>>> = Mutex::new(None);

/// The cache key for one host and credential: the credential only as a hash.
pub(crate) fn viewer_key(host: &str, credential: &str) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    credential.hash(&mut hasher);
    format!("{host}:{:x}", hasher.finish())
}

pub(crate) fn cached_viewer(key: &str, now: Instant) -> Option<String> {
    let guard = VIEWERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.as_ref()?.get(key).filter(|(_, at)| now.duration_since(*at) < VIEWER_TTL).map(|(id, _)| id.clone())
}

pub(crate) fn remember_viewer(key: String, id: String, now: Instant) {
    let mut guard = VIEWERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    // Bounded: a handful of hosts and credentials in practice; drop stale ones first.
    if map.len() >= 64 {
        map.retain(|_, (_, at)| now.duration_since(*at) < VIEWER_TTL);
        if map.len() >= 64 {
            map.clear();
        }
    }
    map.insert(key, (id, now));
}

/// A remote path without its clone suffix: exactly one `.git` comes off, so a
/// repository actually named `foo.git` (cloned from `foo.git.git`) keeps its name.
pub(crate) fn without_git_suffix(path: &str) -> &str {
    path.strip_suffix(".git").unwrap_or(path)
}

/// A rename title the host will take: trimmed, non-empty, one line, within the
/// host's character limit. The words never quote the title back.
pub(crate) fn rename_title(raw: Option<&str>, limit: usize, noun: &str) -> Result<String> {
    let title = raw.unwrap_or_default().trim();
    ensure!(!title.is_empty(), "Write a title before saving.");
    ensure!(!title.contains(['\n', '\r']), "Keep the {noun} title on one line.");
    ensure!(title.chars().count() <= limit, "Keep the {noun} title to {limit} characters or fewer.");
    Ok(title.to_owned())
}

/// A host error with the title taken out: a refusal may quote what it refused,
/// and the title must not ride into runner error messages.
pub(crate) fn without_title(message: &str, title: &str) -> String {
    if title.is_empty() { message.to_owned() } else { message.replace(title, "the new title") }
}

pub(crate) enum Forge {
    Github,
    Gitlab(gitlab::Remote),
    Bitbucket(bitbucket::Repo),
}

impl Forge {
    pub async fn detect(cwd: &Path) -> Result<Self> {
        match github::run(cwd, "git", &["remote", "get-url", "origin"]).await {
            Ok(url) => Self::from_url(cwd, &url).await,
            Err(_) => {
                let names = github::run(cwd, "git", &["remote"]).await?;
                let Some(name) = names.lines().next().filter(|s| !s.is_empty()) else { bail!("No git remotes") };
                let url = github::run(cwd, "git", &["remote", "get-url", "--", name]).await?;
                Self::from_url(cwd, &url).await
            }
        }
    }

    pub async fn from_url(cwd: &Path, url: &str) -> Result<Self> {
        if let Some(repo) = bitbucket::Repo::parse(url) {
            return Ok(Self::Bitbucket(repo));
        }
        if let Some(remote) = gitlab::Remote::parse(url) {
            match remote.host.as_str() {
                "github.com" | "ssh.github.com" => return Ok(Self::Github),
                "gitlab.com" => return Ok(Self::Gitlab(remote)),
                _ => {}
            }
            let hosts = github::run(cwd, "git", &["config", "--global", "--get-all", "koko.gitLabHost"]).await.unwrap_or_default();
            let host = remote.host.clone();
            if let Some(remote) = gitlab::configured_remote(remote, &hosts) {
                return Ok(Self::Gitlab(remote));
            }
            if std::env::var("GH_HOST").is_ok_and(|h| h.eq_ignore_ascii_case(&host)) {
                return Ok(Self::Github);
            }
            bail!(
                "Unknown Git host {}. For self-hosted GitLab, register the host with git config --global --add koko.gitLabHost <host>. For GitHub Enterprise set GH_HOST.",
                host
            )
        }
        if !url.contains("://") && Path::new(url).is_absolute() && Path::new(url).components().any(|p| p.as_os_str() == "github.com") {
            return Ok(Self::Github);
        }
        bail!("Unsupported Git remote. Use a GitHub, GitLab or Bitbucket Cloud remote.")
    }

    pub async fn list(self, cwd: &Path, gh: &str, state: &str, limit: u32) -> Result<Vec<PullRequest>> {
        match self {
            Self::Github => github::pr_list_with(gh, cwd, state, limit).await,
            Self::Gitlab(remote) => gitlab::pr_list(cwd, remote, state, limit).await,
            Self::Bitbucket(repo) => repo.list(state, limit, None).await,
        }
    }

    pub async fn detail(self, cwd: &Path, number: u64) -> Result<PrDetailResult> {
        match self {
            Self::Github => crate::github_review::detail(cwd, number).await,
            Self::Gitlab(remote) => gitlab::pr_detail(cwd, remote, number).await,
            Self::Bitbucket(repo) => repo.detail(number).await,
        }
    }

    pub async fn create(self, cwd: &Path, gh: &str, title: &str, body: &str, base: &str, draft: bool) -> Result<PullRequest> {
        match self {
            Self::Github => github::pr_create_with(gh, cwd, title, body, base, draft).await,
            Self::Gitlab(remote) => gitlab::pr_create(cwd, remote, title, body, base, draft).await,
            Self::Bitbucket(repo) => repo.create(cwd, title, body, base, draft).await,
        }
    }

    pub async fn base(&self, cwd: &Path, gh: &str) -> String {
        if matches!(self, Self::Github) { github::default_base_with(gh, cwd).await } else { github::local_base(cwd).await }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewer_ids_are_cached_per_host_and_credential_and_expire() {
        let now = Instant::now();
        let key = viewer_key("gitlab.test-cache.example", "token-a");
        assert!(!key.contains("token-a"), "the credential is only hashed into the key");
        assert_ne!(key, viewer_key("gitlab.test-cache.example", "token-b"), "another credential is another account");
        assert_eq!(cached_viewer(&key, now), None);
        remember_viewer(key.clone(), "42".into(), now);
        assert_eq!(cached_viewer(&key, now + Duration::from_secs(60)).as_deref(), Some("42"));
        assert_eq!(cached_viewer(&key, now + VIEWER_TTL), None, "expired answers are asked again");
    }
    #[test]
    fn rename_titles_are_trimmed_bounded_and_never_quoted() {
        assert_eq!(rename_title(Some("  Fix the thing  "), 256, "pull request").unwrap(), "Fix the thing");
        assert!(rename_title(Some("   "), 256, "pull request").is_err());
        assert!(rename_title(None, 256, "pull request").is_err());
        assert!(rename_title(Some("two\nlines"), 256, "pull request").is_err());
        let long = "é".repeat(257);
        let error = rename_title(Some(&long), 256, "pull request").unwrap_err().to_string();
        assert!(error.contains("256") && !error.contains(&long), "{error}");
        assert_eq!(rename_title(Some(&"é".repeat(255)), 255, "merge request").unwrap().chars().count(), 255);
        assert_eq!(without_title("refused \"Secret title\" here", "Secret title"), "refused \"the new title\" here");
    }

    #[tokio::test]
    async fn public_remotes_need_no_cli_to_select_the_provider() {
        let dir = Path::new(".");
        assert!(matches!(Forge::from_url(dir, "git@github.com:team/app.git").await, Ok(Forge::Github)));
        assert!(matches!(Forge::from_url(dir, "https://gitlab.com/team/sub/app.git").await, Ok(Forge::Gitlab(_))));
        assert!(matches!(Forge::from_url(dir, "https://bitbucket.org/team/app").await, Ok(Forge::Bitbucket(_))));
        let remote = gitlab::Remote::parse("https://code.example.org:8443/team/sub/app.git").unwrap();
        assert_eq!(remote.host, "code.example.org:8443");
        assert!(gitlab::is_gitlab_host(&remote.host, "code.example.org:8443"));
    }
}
