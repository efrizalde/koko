//! Per-chat folders for chats without a project.
//!
//! Every such chat runs in its own folder under the free-chat root
//! (`<data>/free-chat/<thread id>`, one host-minted segment; a client never
//! chooses the path), so files one chat creates are invisible to the next.
//! Chats from before per-chat folders share the root itself and stay
//! readable: the root is the legacy folder, never deleted with a chat.
//!
//! A folder is accepted on resume or session start only after
//! canonicalization: the root itself, or exactly one segment below it. A
//! path that climbs out (`..`) or a symlink that leaves the root is refused,
//! and a free-chat folder is never resolved as belonging to a project.

use std::path::{Component, Path, PathBuf};

use anyhow::{Result, anyhow};
use koko_protocol::{Project, Thread, ThreadId, is_free_chat_project};

use super::Orchestrator;

/// Where a path sits relative to the free-chat root.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FreeChatFolder {
    /// The shared root itself: a chat from before per-chat folders.
    Legacy,
    /// One segment below the root: a single chat's own folder.
    PerChat,
}

/// Classify `path` against each candidate root. `Ok(None)` means the path
/// has nothing to do with free chats. A path that names the root but
/// resolves outside it, or deeper than one segment inside it, is refused:
/// it claims to be a chat folder and is not one.
pub(crate) fn classify(path: &Path, roots: &[PathBuf]) -> Result<Option<FreeChatFolder>> {
    let canonical = match path.canonicalize() {
        Ok(canonical) => canonical,
        // A missing folder classifies by spelling alone, so callers can
        // refuse an escaping path before deciding to recreate anything.
        Err(_) => {
            // A dangling link claiming the root resolves nowhere we can
            // verify; refuse it rather than recreating through the link.
            if std::fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink())
                && roots.iter().any(|root| path.starts_with(root))
            {
                return Err(anyhow!("The folder {} escapes the free-chat folder. Refusing to use it as a chat folder.", path.display()));
            }
            return classify_spelling(path, roots);
        }
    };
    for root in roots {
        let Ok(canonical_root) = root.canonicalize() else { continue };
        if canonical == canonical_root {
            return Ok(Some(FreeChatFolder::Legacy));
        }
        if canonical.parent() == Some(canonical_root.as_path()) {
            return Ok(Some(FreeChatFolder::PerChat));
        }
        if canonical.starts_with(&canonical_root) {
            return Err(anyhow!(
                "The folder {} is inside the free-chat folder but is not a chat folder. \
                 A chat folder is one folder directly under {}.",
                path.display(),
                root.display()
            ));
        }
        if path.starts_with(root) || path.starts_with(&canonical_root) {
            return Err(anyhow!(
                "The folder {} escapes the free-chat folder {}. Refusing to use it as a chat folder.",
                path.display(),
                root.display()
            ));
        }
    }
    Ok(None)
}

/// Classification for a path that does not exist (yet): only its spelling
/// can claim the root, and only the root or one plain segment below it is a
/// chat folder.
fn classify_spelling(path: &Path, roots: &[PathBuf]) -> Result<Option<FreeChatFolder>> {
    for root in roots {
        if path == root.as_path() {
            return Ok(Some(FreeChatFolder::Legacy));
        }
        if let Ok(rest) = path.strip_prefix(root) {
            let mut parts = rest.components();
            return match (parts.next(), parts.next()) {
                (Some(Component::Normal(_)), None) => Ok(Some(FreeChatFolder::PerChat)),
                _ => Err(anyhow!(
                    "The folder {} escapes the free-chat folder {}. Refusing to use it as a chat folder.",
                    path.display(),
                    root.display()
                )),
            };
        }
    }
    Ok(None)
}

/// Remove a chat folder and everything in it. Symlinks are removed as
/// links, never followed, so nothing outside the folder is touched.
fn remove_folder(path: &Path) -> Result<()> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        // A link (or a stray file where the folder was) goes as itself.
        return remove_link_or_file(path);
    }
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let child = entry.path();
        let kind = entry.file_type()?;
        if kind.is_symlink() || !kind.is_dir() {
            remove_link_or_file(&child)?;
        } else {
            remove_folder(&child)?;
        }
    }
    std::fs::remove_dir(path)?;
    Ok(())
}

fn remove_link_or_file(path: &Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        // A Windows junction is a directory link: remove_dir unlinks it
        // without touching its target.
        Err(error) => std::fs::remove_dir(path).map_err(|_| error.into()),
    }
}

impl Orchestrator {
    /// The free-chat root under this daemon's data folder.
    fn free_chat_root(&self) -> PathBuf {
        self.inner.paths.root.join("free-chat")
    }

    /// Every spelling of the root a path may claim: the data folder's, and
    /// the hidden project's stored path (they differ after a data move).
    fn free_chat_roots(&self) -> Vec<PathBuf> {
        let mut roots = vec![self.free_chat_root()];
        if let Ok(Some(project)) = self.inner.store.project_get(koko_protocol::FREE_CHAT_PROJECT_ID) {
            let stored = PathBuf::from(project.path);
            if !roots.contains(&stored) {
                roots.push(stored);
            }
        }
        roots
    }

    /// Classify a path against this daemon's free-chat root.
    pub(crate) fn classify_free_chat_path(&self, path: &Path) -> Result<Option<FreeChatFolder>> {
        classify(path, &self.free_chat_roots())
    }

    /// The hidden free-chat project when `path` is a chat folder, so a
    /// resumed or imported session there never becomes a user project.
    pub(crate) fn free_chat_project_for_path(&self, path: &Path) -> Result<Option<Project>> {
        match self.classify_free_chat_path(path)? {
            Some(_) => Ok(Some(self.ensure_free_chat_project()?)),
            None => Ok(None),
        }
    }

    /// Mint (or reuse, on a retried create) the folder for one chat:
    /// `<root>/<thread id>`, created by the host, never chosen by a client.
    pub(crate) fn create_free_chat_folder(&self, project: &Project, thread_id: ThreadId) -> Result<PathBuf> {
        let root = PathBuf::from(&project.path);
        std::fs::create_dir_all(&root)?;
        let folder = root.join(thread_id.to_string());
        match std::fs::symlink_metadata(&folder) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(anyhow!(
                    "The chat folder {} already exists and is not a folder. Move it aside and start the chat again.",
                    folder.display()
                ));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir(&folder)?,
            Err(error) => return Err(error.into()),
        }
        // The folder just made (or found) must resolve to one segment
        // under the root; anything else means the root itself was swapped.
        match classify(&folder, std::slice::from_ref(&root))? {
            Some(FreeChatFolder::PerChat) => Ok(folder),
            _ => Err(anyhow!("The chat folder {} does not resolve inside the free-chat folder.", folder.display())),
        }
    }

    /// The working directory a free chat's session may start in. A legacy
    /// chat keeps the shared root; a per-chat folder is recreated when it
    /// went missing; a folder escaping the root is refused outright.
    pub(crate) fn validate_free_chat_cwd(&self, thread: &Thread) -> Result<PathBuf> {
        let cwd = PathBuf::from(&thread.cwd);
        match self.classify_free_chat_path(&cwd)? {
            Some(_) => {
                if !cwd.is_dir() {
                    // Spelling classified it, so it is the root or one plain
                    // segment below it: safe to recreate empty.
                    std::fs::create_dir_all(&cwd)?;
                    match self.classify_free_chat_path(&cwd)? {
                        Some(_) => Ok(cwd),
                        None => Err(anyhow!("The chat folder {} does not resolve inside the free-chat folder.", cwd.display())),
                    }
                } else {
                    Ok(cwd)
                }
            }
            None => Err(anyhow!(
                "This chat's folder {} is outside the free-chat folder, so its session cannot start there. \
                 Move the folder back under {} or start a new chat.",
                cwd.display(),
                self.free_chat_root().display()
            )),
        }
    }

    /// Delete a thread for good: archive first (stops the turn, closes the
    /// session, tells clients), drop the row, then remove its per-chat
    /// folder. The legacy shared root stays, and a folder another thread
    /// still uses (a fork into the same folder, a delegated child) stays
    /// until that thread goes too.
    pub(crate) async fn delete_thread(&self, thread_id: ThreadId) -> Result<()> {
        let thread = self.inner.store.thread_get(thread_id)?;
        // Queued prompts die with the thread row (the queue cascades), so a
        // schedule run or thread message still waiting on one settles first,
        // before archiving stops the turn it was queued behind. A queued
        // schedule run left open also blocks its schedule's later runs.
        for queued in self.inner.store.queue_list(Some(thread_id))? {
            self.messaging_queue_removed(thread_id, queued.id);
            self.schedule_queued_removed(thread_id, queued.id);
        }
        self.cleanup_thread_pal_consultations(thread_id).await;
        self.archive_thread_for_cleanup(thread_id).await?;
        self.inner.store.thread_delete(thread_id)?;
        self.project_memory_thread_deleted(thread_id);
        if let Some(thread) = thread
            && is_free_chat_project(thread.project_id)
            && let Err(error) = self.remove_free_chat_folder(&thread)
        {
            // The thread is gone either way; a folder that could not be
            // removed is reported, not hidden, but does not resurrect it.
            tracing::warn!(thread_id = %thread_id, %error, "could not remove a deleted chat's folder");
        }
        Ok(())
    }

    fn remove_free_chat_folder(&self, thread: &Thread) -> Result<()> {
        let cwd = PathBuf::from(&thread.cwd);
        if self.classify_free_chat_path(&cwd)? != Some(FreeChatFolder::PerChat) {
            return Ok(());
        }
        let canonical = cwd.canonicalize().unwrap_or_else(|_| cwd.clone());
        let still_used = self.inner.store.threads_list(None, true)?.iter().any(|other| {
            other.id != thread.id
                && is_free_chat_project(other.project_id)
                && (Path::new(&other.cwd) == cwd.as_path() || Path::new(&other.cwd).canonicalize().is_ok_and(|path| path == canonical))
        });
        if still_used {
            return Ok(());
        }
        remove_folder(&cwd)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("koko-free-chat-folder-{}", uuid::Uuid::now_v7()));
            std::fs::create_dir_all(root.join("free-chat")).unwrap();
            Self(root)
        }

        fn root(&self) -> PathBuf {
            self.0.join("free-chat")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn root_and_one_segment_are_chat_folders_and_outside_is_not() {
        let scratch = Scratch::new();
        let root = scratch.root();
        let chat = root.join("chat-a");
        std::fs::create_dir_all(&chat).unwrap();
        let outside = scratch.0.join("elsewhere");
        std::fs::create_dir_all(&outside).unwrap();

        assert_eq!(classify(&root, std::slice::from_ref(&root)).unwrap(), Some(FreeChatFolder::Legacy));
        assert_eq!(classify(&chat, std::slice::from_ref(&root)).unwrap(), Some(FreeChatFolder::PerChat));
        assert_eq!(classify(&outside, std::slice::from_ref(&root)).unwrap(), None);
        // A missing per-chat folder still classifies by spelling.
        assert_eq!(classify(&root.join("chat-b"), std::slice::from_ref(&root)).unwrap(), Some(FreeChatFolder::PerChat));
    }

    #[test]
    fn climbing_out_and_deeper_paths_are_refused() {
        let scratch = Scratch::new();
        let root = scratch.root();
        std::fs::create_dir_all(root.join("chat-a/nested")).unwrap();
        std::fs::create_dir_all(scratch.0.join("elsewhere")).unwrap();

        let climbed = root.join("chat-a/../../elsewhere");
        let error = classify(&climbed, std::slice::from_ref(&root)).unwrap_err().to_string();
        assert!(error.contains("escapes"), "{error}");
        let deeper = root.join("chat-a/nested");
        let error = classify(&deeper, std::slice::from_ref(&root)).unwrap_err().to_string();
        assert!(error.contains("not a chat folder"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_leaving_the_root_is_refused_and_removal_never_follows_links() {
        let scratch = Scratch::new();
        let root = scratch.root();
        let outside = scratch.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep.txt"), "keep").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();

        let error = classify(&root.join("escape"), std::slice::from_ref(&root)).unwrap_err().to_string();
        assert!(error.contains("escapes"), "{error}");

        // Deleting a chat folder removes a link inside it as a link.
        let chat = root.join("chat-a");
        std::fs::create_dir_all(chat.join("sub")).unwrap();
        std::fs::write(chat.join("mine.txt"), "mine").unwrap();
        std::os::unix::fs::symlink(&outside, chat.join("sub/linked")).unwrap();
        remove_folder(&chat).unwrap();
        assert!(!chat.exists());
        assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
    }
}
