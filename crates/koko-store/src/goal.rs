//! A thread's persistent goal (#114): one row per thread in
//! `thread_goals`, maintained by `thread_goal_updated` events in the same
//! transaction (see `append_event_in_transaction`), so the table and the log
//! never disagree. The daemon reads the row at every turn dispatch, which is
//! what carries the goal across compaction, harness switches and restarts
//! without it ever entering the message history.

use anyhow::Result;
use koko_protocol::ThreadId;
use koko_protocol::methods::ThreadGoal;
use rusqlite::{Connection, OptionalExtension, params};

use crate::{Store, parse_time};

impl Store {
    /// The thread's goal, or `None` when none is set (or the thread is gone).
    pub fn thread_goal(&self, thread_id: ThreadId) -> Result<Option<ThreadGoal>> {
        self.with(|c| thread_goal(c, thread_id))
    }
}

pub(crate) fn thread_goal(c: &Connection, thread_id: ThreadId) -> Result<Option<ThreadGoal>> {
    Ok(c.query_row("SELECT text, paused, revision, updated_at FROM thread_goals WHERE thread_id = ?1", [thread_id.to_string()], |r| {
        Ok(ThreadGoal { text: r.get(0)?, paused: r.get::<_, i64>(1)? != 0, revision: r.get(2)?, updated_at: parse_time(r.get(3)?)? })
    })
    .optional()?)
}

/// Apply one goal event to the table. Called from
/// `append_event_in_transaction` so the row and the log commit together; a
/// clear (`None`) deletes the row.
pub(crate) fn apply_goal_event(c: &Connection, thread_id: ThreadId, goal: Option<&ThreadGoal>) -> Result<()> {
    match goal {
        Some(goal) => {
            c.execute(
                "INSERT INTO thread_goals(thread_id, text, paused, revision, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(thread_id) DO UPDATE SET
                   text = excluded.text, paused = excluded.paused,
                   revision = excluded.revision, updated_at = excluded.updated_at",
                params![thread_id.to_string(), goal.text, i64::from(goal.paused), goal.revision, goal.updated_at.to_rfc3339(),],
            )?;
        }
        None => {
            c.execute("DELETE FROM thread_goals WHERE thread_id = ?1", [thread_id.to_string()])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use koko_protocol::event::EventPayload;
    use koko_protocol::{Project, Thread};
    use uuid::Uuid;

    fn fixture() -> (Store, ThreadId) {
        let store = Store::open_in_memory().unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(), "name": "goal", "path": "/tmp/goal",
            "is_git": false, "created_at": "2026-12-17T00:00:00Z", "updated_at": "2026-12-17T00:00:00Z"
        }))
        .unwrap();
        store.project_insert(&project).unwrap();
        let thread: Thread = serde_json::from_value(serde_json::json!({
            "id": Uuid::now_v7(), "project_id": project.id, "title": "Goal",
            "provider": {"kind": "claude-code", "instance": "default"},
            "permission_mode": "supervised", "status": "idle", "cwd": "/tmp/goal",
            "pinned": false, "created_at": "2026-12-17T00:00:00Z",
            "updated_at": "2026-12-17T00:00:00Z", "last_seq": 1
        }))
        .unwrap();
        store.thread_upsert(&thread).unwrap();
        (store, thread.id)
    }

    #[test]
    fn goal_events_maintain_the_row_and_clear_deletes_it() {
        let (store, thread_id) = fixture();
        assert_eq!(store.thread_goal(thread_id).unwrap(), None);

        let goal = ThreadGoal { text: "Ship the parser".into(), paused: false, revision: 1, updated_at: Utc::now() };
        store.event_append(thread_id, None, EventPayload::ThreadGoalUpdated { goal: Some(goal.clone()) }).unwrap();
        assert_eq!(store.thread_goal(thread_id).unwrap(), Some(goal.clone()));

        let paused = ThreadGoal { paused: true, revision: 2, ..goal };
        store.event_append(thread_id, None, EventPayload::ThreadGoalUpdated { goal: Some(paused.clone()) }).unwrap();
        assert_eq!(store.thread_goal(thread_id).unwrap(), Some(paused));

        store.event_append(thread_id, None, EventPayload::ThreadGoalUpdated { goal: None }).unwrap();
        assert_eq!(store.thread_goal(thread_id).unwrap(), None);
    }
}
