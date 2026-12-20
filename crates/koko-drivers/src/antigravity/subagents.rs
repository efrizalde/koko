use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use koko_protocol::{EventOrigin, RuntimeTaskKind, RuntimeTaskStatus};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::{DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, SpawnedSession};

struct Launch {
    input: Value,
    at: Instant,
    child: Option<String>,
}

#[derive(Default)]
struct Router {
    parent: String,
    launches: HashMap<String, Launch>,
    active: HashSet<String>,
    seen: HashSet<String>,
}

// ACP sends the child's tools on the parent's stream. The daemon buffers
// SubagentOnly events by provider id until the corresponding task arrives.
fn child_id(id: &str, parent: &str) -> Option<String> {
    let (child, inner) = id.split_once(':')?;
    (child != parent && !inner.is_empty() && uuid::Uuid::parse_str(child).is_ok()).then(|| child.to_owned())
}

fn result_id(output: &Value) -> Option<String> {
    let parsed;
    let object = if let Some(text) = output.as_str() {
        parsed = serde_json::from_str::<Value>(text.get(text.find('{')?..)?).ok()?;
        &parsed
    } else {
        output
    };
    let id = object["conversationId"].as_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    Some(id.into())
}

// Antigravity elides the middle of long prompts in transcript.jsonl.
fn matches_prompt(full: &str, logged: &str) -> bool {
    if logged.is_empty() {
        return false;
    }
    if full == logged {
        return true;
    }
    let Some((prefix, rest)) = logged.split_once("\n<truncated ") else { return false };
    let Some((count, suffix)) = rest.split_once(" bytes>\n") else { return false };
    !prefix.is_empty()
        && !suffix.is_empty()
        && full
            .strip_prefix(prefix)
            .and_then(|tail| tail.strip_suffix(suffix))
            .is_some_and(|middle| !middle.is_empty() && count.parse::<usize>() == Ok(middle.len()))
}

impl Router {
    fn event(&mut self, event: DriverEvent) -> DriverEvent {
        let id = match &event {
            DriverEvent::SessionBound { session_id, .. } => {
                if self.parent != *session_id {
                    *self = Self { parent: session_id.clone(), ..Self::default() };
                }
                return event;
            }
            DriverEvent::ToolStarted(call) => &call.id,
            DriverEvent::ToolCompleted { tool_call_id, .. } => tool_call_id,
            _ => return event,
        };
        if let Some(task_id) = child_id(id, &self.parent) {
            return DriverEvent::SubagentOnly { task_id, event: Box::new(event) };
        }
        match &event {
            DriverEvent::ToolStarted(call) if call.input["invoke_subagent"] == true => {
                self.launches.insert(id.clone(), Launch { input: call.input.clone(), at: Instant::now(), child: None });
            }
            DriverEvent::ToolCompleted { output, is_error, .. } => {
                if *is_error {
                    self.launches.remove(id);
                } else if let Some(launch) = self.launches.get_mut(id) {
                    launch.child = result_id(output);
                }
            }
            _ => {}
        }
        event
    }

    fn observe(&mut self, snapshot: Snapshot) -> Vec<DriverEvent> {
        let Snapshot { child, prompt, status, text } = snapshot;
        let mut events = Vec::new();
        let id = format!("agy:{child}");
        if !self.seen.contains(&child) {
            // Siblings can start in any order. Never assign a launch by arrival order.
            let direct = self.launches.iter().find(|(_, l)| l.child.as_ref() == Some(&child));
            let mut matches = self
                .launches
                .iter()
                .filter(|(_, l)| l.child.is_none() && l.input["prompt"].as_str().is_some_and(|full| matches_prompt(full, &prompt)));
            let unique = matches.next().filter(|_| matches.next().is_none());
            let Some((call, launch)) = direct.or(unique) else { return events };
            let call = call.clone();
            let field = |key: &str| launch.input[key].as_str().map(str::to_owned);
            events.push(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                id: id.clone(),
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Running,
                title: field("description").unwrap_or_else(|| "Subagent".into()),
                detail: None,
                provider_type: field("subagent_type"),
                parent_id: None,
                tool_call_id: Some(call.clone()),
                provider_thread_id: Some(child.clone()),
                model: field("model"),
                effort: None,
                backgrounded: true,
                last_tool_name: None,
                usage: None,
                stats: Default::default(),
                capabilities: Default::default(),
            }));
            events.push(DriverEvent::SubagentPrompt { task_id: id.clone(), prompt: field("prompt").unwrap_or(prompt) });
            self.launches.remove(&call);
            self.seen.insert(child.clone());
            self.active.insert(child.clone());
        }
        if let Some(status) = status
            && self.active.remove(&child)
        {
            if !text.is_empty() {
                events.push(DriverEvent::SubagentOnly {
                    task_id: id.clone(),
                    event: Box::new(DriverEvent::MessageCompleted {
                        message_id: format!("{child}:reply"),
                        origin: EventOrigin::Root,
                        text,
                        thinking: None,
                    }),
                });
            }
            events.push(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(id, status)));
        }
        events
    }
}

struct Snapshot {
    child: String,
    prompt: String,
    status: Option<RuntimeTaskStatus>,
    text: String,
}

// Only inspect conversations owned by this session in this account. Idle by
// itself can be a gap between tools, so also require a terminal planner step.
fn snapshots(home: &Path, parent: &str, skip: &HashSet<String>, since: i64) -> Vec<Snapshot> {
    let root = home.join(".gemini/antigravity-cli");
    let Some(db) = super::acp::open_read_only(&root.join("conversation_summaries.db")) else { return vec![] };
    let Ok(mut query) =
        db.prepare("SELECT conversation_id,status,not_fully_idle,killed FROM conversation_summaries WHERE parent_conversation_id=?1")
    else {
        return vec![];
    };
    let Ok(rows) =
        query.query_map([parent], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, bool>(2)?, r.get::<_, bool>(3)?)))
    else {
        return vec![];
    };
    let records: Vec<_> = rows.flatten().collect();
    records
        .into_iter()
        .filter_map(|(child, state, busy, killed)| {
            if skip.contains(&child) || uuid::Uuid::parse_str(&child).is_err() {
                return None;
            }
            let path = root.join("brain").join(&child).join(".system_generated/logs/transcript.jsonl");
            if path.metadata().ok()?.len() > 16 * 1024 * 1024 {
                return None;
            }
            let data = std::fs::read_to_string(path).ok()?;
            let first: Value = serde_json::from_str(data.lines().next()?).ok()?;
            if chrono::DateTime::parse_from_rfc3339(first["created_at"].as_str()?).ok()?.timestamp() < since {
                return None;
            }
            let prompt = first["content"].as_str()?.split_once(" content=")?.1.trim_end_matches("</SYSTEM_MESSAGE>").trim().to_owned();
            let last: Value = serde_json::from_str(data.lines().next_back()?).ok()?;
            let status = if killed {
                Some(RuntimeTaskStatus::Stopped)
            } else if busy || state != "CASCADE_RUN_STATUS_IDLE" {
                None
            } else if last["type"] == "ERROR" {
                Some(RuntimeTaskStatus::Failed)
            } else if last["type"] == "PLANNER_RESPONSE"
                && last["status"] == "DONE"
                && last["tool_calls"].as_array().is_none_or(Vec::is_empty)
            {
                Some(RuntimeTaskStatus::Completed)
            } else {
                None
            };
            Some(Snapshot { child, prompt, status, text: last["content"].as_str().unwrap_or_default().to_owned() })
        })
        .collect()
}

pub(super) fn route(session: SpawnedSession, home: Option<PathBuf>) -> SpawnedSession {
    let Some(home) = home else { return session };
    let SpawnedSession { session, events: mut source } = session;
    let (tx, events) = mpsc::channel(128);
    let since = chrono::Utc::now().timestamp();
    tokio::spawn(async move {
        let mut router = Router::default();
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = tx.closed() => break,
                event = source.recv() => {
                    let Some(event) = event else { break };
                    if tx.send(router.event(event)).await.is_err() { break }
                }
                _ = tick.tick(), if !router.parent.is_empty() && (!router.launches.is_empty() || !router.active.is_empty()) => {
                    router.launches.retain(|_, launch| launch.at.elapsed() < Duration::from_secs(120));
                    let skip = router.seen.difference(&router.active).cloned().collect();
                    let parent = router.parent.clone();
                    let home = home.clone();
                    let Ok(rows) = tokio::task::spawn_blocking(move || snapshots(&home, &parent, &skip, since)).await else { break };
                    for row in rows {
                        for event in router.observe(row) {
                            if tx.send(event).await.is_err() { return }
                        }
                    }
                }
            }
        }
    });
    SpawnedSession { session, events }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_siblings_require_unique_matching_edges_and_byte_count() {
        let mut router = Router::default();
        for (id, prompt) in [("one", "start\u{732b}end"), ("two", "startabcend"), ("three", "otherabcend")] {
            router.launches.insert(id.into(), Launch { input: serde_json::json!({"prompt": prompt}), at: Instant::now(), child: None });
        }
        let snapshot =
            || Snapshot { child: "child".into(), prompt: "start\n<truncated 3 bytes>\nend".into(), status: None, text: String::new() };
        assert!(router.observe(snapshot()).is_empty());
        router.launches.remove("two");
        let events = router.observe(snapshot());
        assert!(matches!(&events[0], DriverEvent::RuntimeTaskStarted(task) if task.tool_call_id.as_deref() == Some("one")));
        assert!(matches!(&events[1], DriverEvent::SubagentPrompt { prompt, .. } if prompt == "start\u{732b}end"));
        assert!(router.observe(snapshot()).is_empty());
        assert!(!matches_prompt("start\u{732b}end", "start\n<truncated 1 bytes>\nend"));
        assert!(!matches_prompt("start\u{732b}end", "start\n<truncated 3 bytes>\nwrong"));
    }
}
