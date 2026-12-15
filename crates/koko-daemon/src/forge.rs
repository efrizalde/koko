//! Select the provider before probing a CLI or asking for credentials.
use crate::{bitbucket, github, gitlab};
use anyhow::{Result, bail};
use koko_protocol::methods::*;
use std::path::Path;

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
            if gitlab::is_gitlab_host(&remote.host, &hosts) {
                return Ok(Self::Gitlab(remote));
            }
            if std::env::var("GH_HOST").is_ok_and(|h| h.eq_ignore_ascii_case(&remote.host)) {
                return Ok(Self::Github);
            }
            bail!(
                "Unknown Git host {}. For self-hosted GitLab, register the host with git config --global --add koko.gitLabHost <host>. For GitHub Enterprise set GH_HOST.",
                remote.host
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
