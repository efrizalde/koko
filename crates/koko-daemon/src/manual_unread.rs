//! Manual "mark unread" marks (#50), kept by the daemon so every client of
//! this machine reflects them and they survive restarts. A mark is scoped
//! to the device that made it and carries a token naming that instance of
//! the mark: a read receipt clears only its own device's mark and only
//! when it carries the current token, so a delayed or tokenless receipt
//! from another client cannot clear a pending mark. The whole list rides
//! `threads.unread.changed`; a client that missed one reads
//! `threads.unread.list` on reconnect.

use std::sync::{Arc, Mutex};

use anyhow::Result;
use koko_protocol::ThreadStatus;
use koko_protocol::methods::{ManualUnreadMark, ThreadsUnreadChangedNotification, ThreadsUnreadSetParams};
use koko_store::Store;
use tokio::sync::broadcast;

const KEY: &str = "threads.manual_unread.v1";
/// Device ids and tokens are client-minted labels, not free text.
const MAX_DEVICE_ID: usize = 128;

#[derive(Clone)]
pub struct ManualUnread {
    inner: Arc<Inner>,
}

struct Inner {
    store: Store,
    /// Serializes read-modify-write of the one meta value.
    lock: Mutex<()>,
    changed: broadcast::Sender<ThreadsUnreadChangedNotification>,
}

impl ManualUnread {
    pub fn new(store: Store) -> Self {
        Self { inner: Arc::new(Inner { store, lock: Mutex::new(()), changed: broadcast::channel(64).0 }) }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ThreadsUnreadChangedNotification> {
        self.inner.changed.subscribe()
    }

    /// Every device's marks, oldest first. A value that no longer parses
    /// reads as no marks rather than failing the list.
    pub fn list(&self) -> Result<Vec<ManualUnreadMark>> {
        let mut marks: Vec<ManualUnreadMark> =
            self.inner.store.meta_get(KEY)?.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
        marks.sort_by(|a, b| a.marked_at.cmp(&b.marked_at).then_with(|| a.token.cmp(&b.token)));
        Ok(marks)
    }

    /// Mark or clear one device's mark on a thread, returning the whole
    /// list. Marking a thread that waits for input or errored is refused:
    /// it already asks for the reader, and the clients hide the action
    /// there, so a mark arriving anyway is stale. Clearing is a read
    /// receipt: without the current token it changes nothing.
    pub fn set(&self, params: &ThreadsUnreadSetParams) -> Result<Vec<ManualUnreadMark>> {
        let device_id = params.device_id.trim();
        if device_id.is_empty() || device_id.len() > MAX_DEVICE_ID {
            anyhow::bail!("a device id is required");
        }
        let _guard = self.inner.lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut marks = self.list()?;
        if params.unread {
            let thread = self.inner.store.thread_get(params.thread_id)?.ok_or_else(|| anyhow::anyhow!("thread not found"))?;
            if thread.parent_thread_id.is_some() || thread.subagent.is_some() {
                anyhow::bail!("a child thread cannot be marked unread");
            }
            match thread.status {
                ThreadStatus::AwaitingApproval => anyhow::bail!("the thread is waiting for input"),
                ThreadStatus::Failed => anyhow::bail!("the thread errored"),
                ThreadStatus::Archived => anyhow::bail!("the thread is archived"),
                _ => {}
            }
            // A fresh token every mark: a receipt answering the previous
            // mark must not clear this one.
            marks.retain(|mark| !(mark.thread_id == params.thread_id && mark.device_id == device_id));
            marks.push(ManualUnreadMark {
                thread_id: params.thread_id,
                device_id: device_id.to_string(),
                token: uuid::Uuid::now_v7().to_string(),
                marked_at: chrono::Utc::now(),
            });
        } else {
            let Some(token) = params.token.as_deref().filter(|token| !token.is_empty()) else {
                return Ok(marks);
            };
            let before = marks.len();
            marks.retain(|mark| !(mark.thread_id == params.thread_id && mark.device_id == device_id && mark.token == token));
            if marks.len() == before {
                return Ok(marks);
            }
        }
        self.inner.store.meta_set(KEY, &serde_json::to_string(&marks)?)?;
        let _ = self.inner.changed.send(ThreadsUnreadChangedNotification { marks: marks.clone() });
        Ok(marks)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use koko_protocol::{Project, Thread, ThreadId};

    fn fixture() -> (ManualUnread, ThreadId) {
        let store = Store::open_in_memory().unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::now_v7(), "name": "manual-unread", "path": "/tmp/manual-unread",
            "is_git": false, "created_at": "2026-12-12T00:00:00Z", "updated_at": "2026-12-12T00:00:00Z"
        }))
        .unwrap();
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": uuid::Uuid::now_v7(), "project_id": project.id, "title": "Mark me",
            "provider": {"kind": "claude-code", "instance": "default"},
            "permission_mode": "supervised", "status": "idle", "cwd": "/tmp/manual-unread",
            "pinned": false, "created_at": "2026-12-12T00:00:00Z",
            "updated_at": "2026-12-12T00:00:00Z", "last_seq": 1
        }))
        .unwrap();
        let id = thread.id;
        store.thread_upsert(&thread).unwrap();
        (ManualUnread::new(store), id)
    }

    fn set_status(unread: &ManualUnread, thread_id: ThreadId, status: ThreadStatus) {
        let mut thread = unread.inner.store.thread_get(thread_id).unwrap().unwrap();
        thread.status = status;
        unread.inner.store.thread_upsert(&thread).unwrap();
    }

    fn set(thread_id: ThreadId, device_id: &str, unread: bool, token: Option<String>) -> ThreadsUnreadSetParams {
        ThreadsUnreadSetParams { thread_id, device_id: device_id.into(), unread, token }
    }

    #[test]
    fn marks_are_per_device_and_only_a_tokened_receipt_clears_its_own() {
        let (unread, thread_id) = fixture();
        let marks = unread.set(&set(thread_id, "phone-1", true, None)).unwrap();
        assert_eq!(marks.len(), 1);
        let phone_token = marks[0].token.clone();
        let marks = unread.set(&set(thread_id, "desktop-1", true, None)).unwrap();
        assert_eq!(marks.len(), 2, "each device keeps its own mark");

        // Tokenless and stale-token receipts change nothing.
        assert_eq!(unread.set(&set(thread_id, "phone-1", false, None)).unwrap().len(), 2);
        assert_eq!(unread.set(&set(thread_id, "phone-1", false, Some("stale".into()))).unwrap().len(), 2);
        // Another device's receipt, even with the phone's token, is not the phone's.
        assert_eq!(unread.set(&set(thread_id, "desktop-1", false, Some(phone_token.clone()))).unwrap().len(), 2);

        let marks = unread.set(&set(thread_id, "phone-1", false, Some(phone_token))).unwrap();
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].device_id, "desktop-1", "the other device's mark stands");
    }

    #[test]
    fn remarking_mints_a_new_token_so_a_delayed_receipt_cannot_clear_it() {
        let (unread, thread_id) = fixture();
        let first = unread.set(&set(thread_id, "phone-1", true, None)).unwrap()[0].token.clone();
        let second = unread.set(&set(thread_id, "phone-1", true, None)).unwrap();
        assert_eq!(second.len(), 1, "re-marking replaces the device's mark");
        assert_ne!(second[0].token, first);
        assert_eq!(unread.set(&set(thread_id, "phone-1", false, Some(first))).unwrap().len(), 1);
    }

    #[test]
    fn waiting_failed_and_archived_threads_refuse_a_mark() {
        let (unread, thread_id) = fixture();
        for status in [ThreadStatus::AwaitingApproval, ThreadStatus::Failed, ThreadStatus::Archived] {
            set_status(&unread, thread_id, status);
            assert!(unread.set(&set(thread_id, "phone-1", true, None)).is_err(), "{status:?}");
        }
        set_status(&unread, thread_id, ThreadStatus::Idle);
        assert_eq!(unread.set(&set(thread_id, "phone-1", true, None)).unwrap().len(), 1);
    }

    #[test]
    fn marks_persist_in_the_store_across_instances() {
        let (unread, thread_id) = fixture();
        unread.set(&set(thread_id, "phone-1", true, None)).unwrap();
        let reopened = ManualUnread::new(unread.inner.store.clone());
        assert_eq!(reopened.list().unwrap().len(), 1);
    }
}
