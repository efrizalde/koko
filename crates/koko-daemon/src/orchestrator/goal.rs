//! A thread's persistent goal (#114): the objective the person set for the
//! thread, stored outside the message history and supplied to the agent on
//! every turn while active. The store row is maintained by
//! `thread_goal_updated` events, so every client of this daemon folds the
//! same goal live and after reload, and turn dispatch reads the row fresh:
//! compaction, a harness or model switch, and a session restart all keep
//! the goal because none of them is where it lives. A paused goal stays
//! stored and is withheld until resumed; clearing deletes it everywhere.
//! Nothing here continues a turn by itself or marks a goal complete:
//! completion stays the person's judgment.

use anyhow::{Result, anyhow};
use chrono::Utc;
use koko_protocol::ThreadId;
use koko_protocol::event::EventPayload;
use koko_protocol::methods::{MAX_THREAD_GOAL_CHARS, ThreadGoal, ThreadsGoalClearParams, ThreadsGoalSetParams};

use super::Orchestrator;

impl Orchestrator {
    /// Set or edit the thread's goal, optionally pausing or resuming it in
    /// the same edit. Editing never sends a message or restarts a turn: the
    /// new text reaches the agent on the next turn. A stale
    /// `expected_revision` is refused rather than overwriting another
    /// client's edit, and an unchanged goal emits no event.
    pub fn set_thread_goal(&self, params: ThreadsGoalSetParams) -> Result<ThreadGoal> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let thread = self.goal_thread(params.thread_id)?;
        let text = params.text.trim().to_string();
        if text.is_empty() {
            return Err(anyhow!("A goal needs some text. Clear the goal instead to remove it."));
        }
        if text.chars().count() > MAX_THREAD_GOAL_CHARS {
            return Err(anyhow!(
                "That goal is {} characters; the limit is {MAX_THREAD_GOAL_CHARS}. Shorten it, or keep the long version in a note and name it in the goal.",
                text.chars().count()
            ));
        }
        let current = self.inner.store.thread_goal(thread.id)?;
        check_revision(current.as_ref(), params.expected_revision)?;
        let paused = params.paused.unwrap_or_else(|| current.as_ref().is_some_and(|goal| goal.paused));
        if let Some(current) = &current
            && current.text == text
            && current.paused == paused
        {
            return Ok(current.clone());
        }
        let goal = ThreadGoal { text, paused, revision: current.as_ref().map_or(1, |goal| goal.revision + 1), updated_at: Utc::now() };
        self.emit(thread.id, None, EventPayload::ThreadGoalUpdated { goal: Some(goal.clone()) })?;
        Ok(goal)
    }

    /// Clear the goal. Idempotent: a thread with no goal stays cleared, and
    /// no event is emitted for a clear that changes nothing.
    pub fn clear_thread_goal(&self, params: ThreadsGoalClearParams) -> Result<()> {
        let _command = self.inner.commands.lock().map_err(|_| anyhow!("command lock poisoned"))?;
        let thread = self.goal_thread(params.thread_id)?;
        let current = self.inner.store.thread_goal(thread.id)?;
        check_revision(current.as_ref(), params.expected_revision)?;
        if current.is_none() {
            return Ok(());
        }
        self.emit(thread.id, None, EventPayload::ThreadGoalUpdated { goal: None })?;
        Ok(())
    }

    /// The provider-copy block for this thread's active goal, read fresh
    /// from the store at turn dispatch. `None` when no goal is set or the
    /// goal is paused, so a paused goal is withheld without being deleted.
    pub(crate) fn thread_goal_instruction(&self, thread_id: ThreadId) -> Result<Option<String>> {
        Ok(self.inner.store.thread_goal(thread_id)?.and_then(|goal| goal.instruction()))
    }

    /// A fork inherits the source's current goal as its own copy: the copied
    /// log only carries goal events through the fork boundary, so the
    /// current record is appended after the copy when it differs. Editing
    /// the fork's goal afterwards never touches the source's.
    pub(crate) fn inherit_thread_goal(&self, source_id: ThreadId, fork_id: ThreadId) -> Result<()> {
        let source = self.inner.store.thread_goal(source_id)?;
        if self.inner.store.thread_goal(fork_id)? != source {
            self.inner.store.event_append(fork_id, None, EventPayload::ThreadGoalUpdated { goal: source })?;
        }
        Ok(())
    }

    /// Adopt a goal carried from another machine (a fork or a move): the
    /// new thread starts with the source's objective as its own copy. A
    /// goal that no longer fits the bound is dropped rather than failing
    /// the fork or move that carried it.
    pub(crate) fn adopt_thread_goal(&self, thread_id: ThreadId, goal: Option<ThreadGoal>) -> Result<()> {
        let Some(mut goal) = goal else { return Ok(()) };
        goal.text = goal.text.trim().to_string();
        if goal.text.is_empty() || goal.text.chars().count() > MAX_THREAD_GOAL_CHARS {
            return Ok(());
        }
        if self.inner.store.thread_goal(thread_id)?.as_ref() != Some(&goal) {
            self.emit(thread_id, None, EventPayload::ThreadGoalUpdated { goal: Some(goal) })?;
        }
        Ok(())
    }

    fn goal_thread(&self, thread_id: ThreadId) -> Result<koko_protocol::Thread> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("thread not found"))?;
        // A subagent thread is read-only, an inbound record thread is inert,
        // and a moved thread's goal lives with it on its new machine.
        self.ensure_not_subagent(thread_id)?;
        self.ensure_not_inbound(thread_id)?;
        if let Some(moved) = &thread.moved {
            return Err(anyhow!(super::move_thread::moved_message(moved)));
        }
        Ok(thread)
    }
}

fn check_revision(current: Option<&ThreadGoal>, expected: Option<i64>) -> Result<()> {
    let Some(expected) = expected else { return Ok(()) };
    // No goal reads as revision 0, the value an editor that opened on an
    // empty goal would name.
    if current.map_or(0, |goal| goal.revision) != expected {
        return Err(anyhow!("This goal changed on another client. Reopen it to see the current text before editing."));
    }
    Ok(())
}
