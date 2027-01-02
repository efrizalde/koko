//! Which tabs each chat had open, on disk, so they open again after Koko itself restarts. Addresses only:
//! cookies are sign-ins and stay in memory.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use koko_protocol::ThreadId;
use serde::{Deserialize, Serialize};

use super::engine::locked;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(super) struct Tabs {
    pub urls: Vec<String>,
    pub front: usize,
    pub next_tab: u32,
}

pub(super) struct Keep {
    file: PathBuf,
    saved: Mutex<BTreeMap<ThreadId, Tabs>>,
}

impl Keep {
    pub(super) fn new(root: &Path) -> Self {
        let file = root.join("cache/agent-browser/tabs.json");
        // A file that cannot be read costs the tabs, nothing else.
        let saved = std::fs::read(&file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Self { file, saved: Mutex::new(saved) }
    }

    pub(super) fn all(&self) -> BTreeMap<ThreadId, Tabs> {
        locked(&self.saved).clone()
    }

    /// Write the tabs of every chat, when they changed.
    pub(super) fn save(&self, now: BTreeMap<ThreadId, Tabs>) {
        let mut saved = locked(&self.saved);
        if *saved == now {
            return;
        }
        if let Err(error) = write(&self.file, &now) {
            tracing::debug!(target: "koko::browser", %error, "could not save the open tabs");
            // Keep the last saved state, so the next save retries this one
            // instead of treating unsaved tabs as already on disk.
            return;
        }
        *saved = now;
    }
}

fn write(file: &Path, tabs: &BTreeMap<ThreadId, Tabs>) -> std::io::Result<()> {
    if tabs.is_empty() {
        return std::fs::remove_file(file).or_else(|error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) });
    }
    let next = file.with_extension("json.new");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&next)?, &serde_json::to_vec(tabs)?)?;
    std::fs::rename(next, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_outlive_the_daemon_until_the_chat_closes() {
        let root = crate::headless_browser::TestDir::new();
        std::fs::create_dir_all(root.path().join("cache/agent-browser")).unwrap();
        let thread: ThreadId = uuid::Uuid::now_v7();
        let tabs = Tabs { urls: vec!["http://localhost:3000/a".into()], front: 0, next_tab: 3 };
        Keep::new(root.path()).save(BTreeMap::from([(thread, tabs.clone())]));
        let later = Keep::new(root.path());
        assert_eq!(later.all().get(&thread), Some(&tabs));
        later.save(BTreeMap::new());
        assert!(!root.path().join("cache/agent-browser/tabs.json").exists());
        std::fs::write(root.path().join("cache/agent-browser/tabs.json"), "{").unwrap();
        assert!(Keep::new(root.path()).all().is_empty(), "a damaged file is no tabs");
    }

    #[test]
    fn a_failed_save_is_retried_by_the_next_save() {
        let root = crate::headless_browser::TestDir::new();
        let thread: ThreadId = uuid::Uuid::now_v7();
        let tabs = Tabs { urls: vec!["http://localhost:3000/a".into()], front: 0, next_tab: 3 };
        let keep = Keep::new(root.path());
        // No cache folder yet, so this write fails and nothing is on disk.
        keep.save(BTreeMap::from([(thread, tabs.clone())]));
        std::fs::create_dir_all(root.path().join("cache/agent-browser")).unwrap();
        // The same tabs again: a failed save must not count as saved.
        keep.save(BTreeMap::from([(thread, tabs.clone())]));
        assert_eq!(Keep::new(root.path()).all().get(&thread), Some(&tabs));
    }
}
