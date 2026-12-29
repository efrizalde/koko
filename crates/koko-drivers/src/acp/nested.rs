//! Subagents a plain ACP agent runs in nested sessions of its own: updates
//! arrive on the same connection under a session id that is not the bound
//! root session's. That structure is the whole signal. The subagent's name
//! is never read, and no list of known agent names is kept, so an unnamed
//! or unrecognized subagent still gets its runtime task and child thread.
//!
//! The task starts with the subagent's first output, before that output is
//! routed, so the daemon can claim it for the child thread instead of the
//! parent. Its prompt, when the agent streams it as user chunks on the
//! nested session, becomes the child thread's first message. ACP gives a
//! nested session no end notice of its own, so the tasks a turn opened
//! settle with that turn: a subagent the parent is waiting on cannot
//! outlive the prompt that spawned it, and one still streaming after the
//! turn ends starts a fresh task with its next output.

use std::collections::HashMap;

use agent_client_protocol::schema::v1::SessionUpdate;
use koko_protocol::{RuntimeTaskKind, RuntimeTaskStatus};

use super::wire;
use crate::{DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate};

/// How much of a nested session's prompt is kept for its child thread.
const PROMPT_KEPT: usize = 32 * 1024;

#[derive(Default)]
struct Child {
    prompt: String,
    started: bool,
    prompt_sent: bool,
}

#[derive(Default)]
pub(crate) struct NestedSessions {
    root: Option<String>,
    children: HashMap<String, Child>,
    order: Vec<String>,
}

fn task_id(session_id: &str) -> String {
    format!("acp:{session_id}")
}

impl NestedSessions {
    pub(crate) fn new(root: Option<String>) -> Self {
        Self { root, ..Self::default() }
    }

    /// The bound root session: every other session id on the connection is
    /// a nested one.
    pub(crate) fn bind(&mut self, root: &str) {
        self.root = Some(root.to_owned());
    }

    pub(crate) fn is_child(&self, session_id: &str) -> bool {
        self.root.as_deref().is_some_and(|root| root != session_id)
    }

    /// One update from a nested session: its task id, and the events to
    /// report before the update itself is routed to the child thread.
    /// `None` when the session is the root's (or no root is bound yet, when
    /// nothing can be told apart and the update stays the reply's).
    pub(crate) fn observe(&mut self, session_id: &str, update: &SessionUpdate) -> Option<(String, Vec<DriverEvent>)> {
        if !self.is_child(session_id) {
            return None;
        }
        if !self.children.contains_key(session_id) {
            self.order.push(session_id.to_owned());
        }
        let child = self.children.entry(session_id.to_owned()).or_default();
        if let SessionUpdate::UserMessageChunk(chunk) = update {
            if child.prompt.len() < PROMPT_KEPT {
                child.prompt.push_str(&wire::chunk_text(&chunk.content));
                let mut kept = PROMPT_KEPT.min(child.prompt.len());
                while !child.prompt.is_char_boundary(kept) {
                    kept -= 1;
                }
                child.prompt.truncate(kept);
            }
            return Some((task_id(session_id), Vec::new()));
        }
        let output = matches!(
            update,
            SessionUpdate::AgentMessageChunk(_)
                | SessionUpdate::AgentThoughtChunk(_)
                | SessionUpdate::ToolCall(_)
                | SessionUpdate::ToolCallUpdate(_)
        );
        // Housekeeping on a nested session (commands, modes, usage) is not
        // the subagent at work and starts no task.
        let events = if output { Self::start(session_id, child) } else { Vec::new() };
        Some((task_id(session_id), events))
    }

    /// The task start (once) and the buffered prompt (once), in that order.
    fn start(session_id: &str, child: &mut Child) -> Vec<DriverEvent> {
        let mut events = Vec::new();
        let id = task_id(session_id);
        if !child.started {
            child.started = true;
            let title = child
                .prompt
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(|line| line.chars().take(160).collect())
                .unwrap_or_else(|| "Subagent".to_owned());
            events.push(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                id: id.clone(),
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Running,
                title,
                detail: None,
                provider_type: None,
                parent_id: None,
                // The launching call is not named on the wire; reporting
                // one would be a guess, so the card stands on its own.
                tool_call_id: None,
                provider_thread_id: Some(session_id.to_owned()),
                model: None,
                effort: None,
                backgrounded: false,
                last_tool_name: None,
                usage: None,
                stats: Default::default(),
                capabilities: Default::default(),
            }));
        }
        if !child.prompt_sent && !child.prompt.trim().is_empty() {
            child.prompt_sent = true;
            events.push(DriverEvent::SubagentPrompt { task_id: id, prompt: std::mem::take(&mut child.prompt) });
        }
        events
    }

    /// The turn that opened these nested sessions ended: every task it
    /// opened settles with it, prompt-only ones included.
    pub(crate) fn finish(&mut self, status: RuntimeTaskStatus) -> Vec<DriverEvent> {
        let mut events = Vec::new();
        for session_id in std::mem::take(&mut self.order) {
            let Some(mut child) = self.children.remove(&session_id) else { continue };
            events.extend(Self::start(&session_id, &mut child));
            events.push(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(task_id(&session_id), status)));
        }
        events
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn update(value: Value) -> SessionUpdate {
        serde_json::from_value(value).unwrap()
    }

    fn chunk(kind: &str, text: &str) -> SessionUpdate {
        update(json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }))
    }

    #[test]
    fn output_first_starts_an_unnamed_task_before_it_is_routed() {
        let mut nested = NestedSessions::new(Some("root".into()));
        // The reply's own session is never a child, and housekeeping on a
        // nested session starts nothing.
        assert!(nested.observe("root", &chunk("agent_message_chunk", "hi")).is_none());
        let (_, events) =
            nested.observe("kid", &update(json!({ "sessionUpdate": "available_commands_update", "availableCommands": [] }))).unwrap();
        assert!(events.is_empty());

        let (id, events) = nested.observe("kid", &chunk("agent_message_chunk", "working")).unwrap();
        assert_eq!(id, "acp:kid");
        let [DriverEvent::RuntimeTaskStarted(task)] = events.as_slice() else { panic!("{events:?}") };
        assert_eq!((task.id.as_str(), task.title.as_str(), task.kind), ("acp:kid", "Subagent", RuntimeTaskKind::Agent));
        assert_eq!(task.provider_thread_id.as_deref(), Some("kid"));
        assert_eq!(task.tool_call_id, None, "no launching call is guessed");

        // Later output starts nothing twice, and the turn's end completes it.
        let (_, events) = nested.observe("kid", &chunk("agent_thought_chunk", "more")).unwrap();
        assert!(events.is_empty());
        let events = nested.finish(RuntimeTaskStatus::Completed);
        let [DriverEvent::RuntimeTaskCompleted(task)] = events.as_slice() else { panic!("{events:?}") };
        assert_eq!((task.id.as_str(), task.status), ("acp:kid", Some(RuntimeTaskStatus::Completed)));
        assert!(nested.finish(RuntimeTaskStatus::Completed).is_empty());
    }

    #[test]
    fn a_streamed_prompt_titles_the_task_and_opens_the_child_thread() {
        let mut nested = NestedSessions::default();
        // No root bound yet: nothing can be told apart.
        assert!(nested.observe("kid", &chunk("agent_message_chunk", "early")).is_none());
        nested.bind("root");

        let (_, events) = nested.observe("kid", &chunk("user_message_chunk", "Audit the parser\nfor panics")).unwrap();
        assert!(events.is_empty(), "the prompt alone starts no task yet");
        let (_, events) =
            nested.observe("kid", &update(json!({ "sessionUpdate": "tool_call", "toolCallId": "t1", "title": "read_file" }))).unwrap();
        let [DriverEvent::RuntimeTaskStarted(task), DriverEvent::SubagentPrompt { task_id, prompt }] = events.as_slice() else {
            panic!("{events:?}")
        };
        assert_eq!(task.title, "Audit the parser");
        assert_eq!((task_id.as_str(), prompt.as_str()), ("acp:kid", "Audit the parser\nfor panics"));
    }

    #[test]
    fn a_prompt_only_child_still_gets_its_task_at_turn_end() {
        let mut nested = NestedSessions::new(Some("root".into()));
        nested.observe("kid", &chunk("user_message_chunk", "Look into it")).unwrap();
        let events = nested.finish(RuntimeTaskStatus::Failed);
        assert!(matches!(&events[0], DriverEvent::RuntimeTaskStarted(task) if task.title == "Look into it"));
        assert!(matches!(&events[1], DriverEvent::SubagentPrompt { prompt, .. } if prompt == "Look into it"));
        assert!(matches!(&events[2], DriverEvent::RuntimeTaskCompleted(task) if task.status == Some(RuntimeTaskStatus::Failed)));
    }
}
