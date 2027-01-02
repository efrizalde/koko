//! Bounded, credential-free link decorations; inaccessible links stay neutral.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Duration};

pub async fn load(cache: &Path, raw: &str) -> Value {
    static GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let Ok(_permit) = GATE.acquire().await else { return json!({}) };
    let Ok(mut url) = reqwest::Url::parse(raw) else { return json!({}) };
    if !matches!(url.scheme(), "https" | "http") || !url.username().is_empty() || url.password().is_some() {
        return json!({});
    }
    url.set_fragment(None);
    url.set_query(None);
    let github = url.host_str() == Some("github.com");
    if !github {
        url.set_path("/");
    }
    let key = Sha256::digest(url.as_str().as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    // Concurrent rows asking for one URL share its refresh; expired lock entries retain no work.
    type Locks = std::collections::HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>;
    static LOCKS: std::sync::LazyLock<std::sync::Mutex<Locks>> = std::sync::LazyLock::new(Default::default);
    let lock = {
        let mut locks = LOCKS.lock().unwrap();
        locks.retain(|_, value| value.strong_count() > 0);
        let lock = locks.get(&key).and_then(std::sync::Weak::upgrade).unwrap_or_else(|| std::sync::Arc::new(tokio::sync::Mutex::new(())));
        locks.insert(key.clone(), std::sync::Arc::downgrade(&lock));
        lock
    };
    let _refresh = lock.lock().await;
    let directory = cache.join("link-icons");
    let file = directory.join(key);
    if let Ok(meta) = tokio::fs::metadata(&file).await
        // Two icons of at most `link_icon::EDGE` px, base64, with their tones.
        && meta.len() < 160 * 1024
        && meta.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age < Duration::from_secs(300))
        && let Ok(bytes) = tokio::fs::read(&file).await
        && let Ok(value) = serde_json::from_slice(&bytes)
    {
        return value;
    }
    let value = if github {
        github_state(&url).await
    } else {
        crate::previews::probe::public_favicons(url.as_str()).await.map(|icons| icons.to_json()).unwrap_or(json!({}))
    };
    if tokio::fs::create_dir_all(&directory).await.is_ok() {
        let mut files = Vec::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&directory).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                if let Ok(meta) = entry.metadata().await {
                    files.push((meta.modified().ok(), entry.path()));
                }
            }
        }
        files.sort_by_key(|entry| entry.0);
        let excess = files.len().saturating_sub(255);
        for (_, path) in files.into_iter().take(excess) {
            let _ = tokio::fs::remove_file(path).await;
        }
        let _ = tokio::fs::write(file, value.to_string()).await;
    }
    value
}
async fn github_state(url: &reqwest::Url) -> Value {
    let parts: Vec<_> = url.path_segments().into_iter().flatten().collect();
    if parts.len() < 4
        || !matches!(parts[2], "issues" | "pull")
        || parts[3].parse::<u64>().is_err()
        || parts[..2].iter().any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
    {
        return json!({});
    }
    let kind = if parts[2] == "pull" { "pulls" } else { "issues" };
    let endpoint = format!("repos/{}/{}/{}/{}", parts[0], parts[1], kind, parts[3]);
    let result = tokio::time::timeout(Duration::from_secs(5), crate::github::run(Path::new("."), "gh", &["api", &endpoint])).await;
    let Ok(Ok(raw)) = result else { return json!({}) };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else { return json!({}) };
    match state_name(&value, kind) {
        Some(state) => json!({"state": state}),
        None => json!({}),
    }
}

/// The link decoration state for one issue or pull reply. A merged or
/// closed pull can still carry `draft: true`, so draft only names an open
/// pull; merged and closed win first. A reply with no state this knows
/// names nothing, so the link stays neutral instead of reading closed.
fn state_name(value: &Value, kind: &str) -> Option<&'static str> {
    if value["merged_at"].is_string() {
        Some("merged")
    } else if value["state"] == "open" {
        Some(if value["draft"] == true { "draft" } else { "open" })
    } else if value["state"] != "closed" {
        None
    } else if matches!(value["state_reason"].as_str(), Some("not_planned" | "duplicate")) || kind == "pulls" {
        Some("not_planned")
    } else {
        Some("completed")
    }
}

#[cfg(test)]
mod tests {
    use super::state_name;
    use serde_json::json;

    #[test]
    fn draft_only_names_an_open_pull() {
        assert_eq!(state_name(&json!({"state": "open", "draft": true}), "pulls"), Some("draft"));
        assert_eq!(state_name(&json!({"state": "open", "draft": false}), "pulls"), Some("open"));
        assert_eq!(
            state_name(&json!({"state": "closed", "draft": true, "merged_at": "2026-12-28T11:59:14Z"}), "pulls"),
            Some("merged"),
            "a merged pull can still carry draft true"
        );
        assert_eq!(
            state_name(&json!({"state": "closed", "draft": true, "merged_at": null}), "pulls"),
            Some("not_planned"),
            "a closed unmerged draft is closed, not a draft"
        );
    }

    #[test]
    fn issue_states_are_unchanged() {
        assert_eq!(state_name(&json!({"state": "open"}), "issues"), Some("open"));
        assert_eq!(state_name(&json!({"state": "closed", "state_reason": "completed"}), "issues"), Some("completed"));
        assert_eq!(state_name(&json!({"state": "closed", "state_reason": "not_planned"}), "issues"), Some("not_planned"));
        assert_eq!(
            state_name(&json!({"state": "closed", "state_reason": "duplicate"}), "issues"),
            Some("not_planned"),
            "a duplicate was not completed"
        );
        assert_eq!(state_name(&json!({}), "issues"), None, "no state names nothing");
        assert_eq!(state_name(&json!({"state": "locked", "draft": true}), "pulls"), None, "an unknown state is not closed");
    }
}
