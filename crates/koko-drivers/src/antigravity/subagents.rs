use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use koko_protocol::{EventOrigin, RuntimeTaskKind, RuntimeTaskStatus, SwarmMemberStatus, ToolCall};
use serde_json::Value;
use tokio::sync::mpsc;

use super::swarm::{self, SwarmWorkerSnapshot};
use super::tools;
use crate::{DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, SpawnedSession};

const MAX_WORKER_TRANSCRIPT_BYTES: u64 = 16 * 1024 * 1024;

struct Launch {
    input: Value,
    at: Instant,
    child: Option<String>,
}

struct TrackedSwarmWorker {
    status: SwarmMemberStatus,
    last_detail: Option<String>,
    last_tool: Option<String>,
    emitted_step: Option<u64>,
    open_tools: HashMap<u64, String>,
    pending_calls: Vec<(String, String)>,
}

#[derive(Default)]
struct Router {
    parent: String,
    launches: HashMap<String, Launch>,
    active: HashSet<String>,
    seen: HashSet<String>,
    has_swarm: bool,
    swarm_launches: HashMap<String, Launch>,
    swarm_workers: HashMap<String, TrackedSwarmWorker>,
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
    let id = object.get("conversationId").or_else(|| object.get("conversation_id")).and_then(Value::as_str)?;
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
    fn has_working_swarm_worker(&self) -> bool {
        self.swarm_workers.values().any(|worker| worker.status == SwarmMemberStatus::Working)
    }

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
            DriverEvent::ToolStarted(call) => {
                if call.input["invoke_subagent"] == true {
                    self.launches.insert(id.clone(), Launch { input: call.input.clone(), at: Instant::now(), child: None });
                } else if call.input["swarm_add"] == true {
                    self.has_swarm = true;
                    self.swarm_launches.insert(id.clone(), Launch { input: call.input.clone(), at: Instant::now(), child: None });
                } else if matches!(call.name.as_str(), "swarm" | "swarm_wait" | "post_message" | "read_board") {
                    self.has_swarm = true;
                }
            }
            DriverEvent::ToolCompleted { output, is_error, .. } => {
                if *is_error {
                    self.launches.remove(id);
                    self.swarm_launches.remove(id);
                } else if let Some(launch) = self.launches.get_mut(id) {
                    launch.child = result_id(output);
                } else if let Some(launch) = self.swarm_launches.get_mut(id) {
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

    fn observe_swarm(&mut self, home: &Path, workers: Vec<SwarmWorkerSnapshot>, session_started_at: i64) -> Vec<DriverEvent> {
        let mut events = Vec::new();
        for worker in workers {
            let conv = worker.conversation_id.clone();
            let id = format!("agy:{conv}");
            let mut tail_transcript = false;
            let mut newly_added = false;
            if !self.swarm_workers.contains_key(&conv) {
                newly_added = true;
                let direct = self.swarm_launches.iter().find(|(_, l)| l.child.as_ref() == Some(&conv));
                let mut by_name = self
                    .swarm_launches
                    .iter()
                    .filter(|(_, l)| l.child.is_none() && l.input.get("description").and_then(Value::as_str) == Some(worker.name.as_str()));
                let unique = by_name.next().filter(|_| by_name.next().is_none());
                let matched_call = direct.or(unique).map(|(call_id, launch)| {
                    let sharded = launch.input.get("action").and_then(Value::as_str) != Some("add");
                    (call_id.clone(), sharded)
                });
                let tool_call_id = matched_call.as_ref().map(|(call_id, _)| call_id.clone());
                if let Some((call_id, false)) = matched_call {
                    self.swarm_launches.remove(&call_id);
                }
                let status = match worker.status {
                    SwarmMemberStatus::Working => RuntimeTaskStatus::Running,
                    SwarmMemberStatus::Waiting if worker.failure.is_some() => RuntimeTaskStatus::Failed,
                    SwarmMemberStatus::Waiting => RuntimeTaskStatus::Completed,
                    SwarmMemberStatus::Killed => RuntimeTaskStatus::Stopped,
                };
                let detail = match (&worker.status, &worker.failure) {
                    (SwarmMemberStatus::Waiting, Some(fail)) => Some(fail.text.clone()),
                    (SwarmMemberStatus::Working, _) => worker.activity.clone().or_else(|| worker.latest_post.clone()),
                    _ => worker.latest_post.clone().or_else(|| worker.activity.clone()),
                };
                let provider_type = Some(if worker.role == "worker" { "swarm".into() } else { worker.role.clone() });
                events.push(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                    id: id.clone(),
                    kind: RuntimeTaskKind::Agent,
                    status,
                    title: worker.name.clone(),
                    detail: detail.clone(),
                    provider_type,
                    parent_id: None,
                    tool_call_id,
                    provider_thread_id: Some(conv.clone()),
                    model: worker.model.clone(),
                    effort: None,
                    backgrounded: true,
                    last_tool_name: worker.last_tool.clone(),
                    usage: None,
                    stats: Default::default(),
                    capabilities: Default::default(),
                }));
                if let Some(brief) = worker.brief.as_deref().filter(|s| !s.is_empty()) {
                    events.push(DriverEvent::SubagentPrompt { task_id: id.clone(), prompt: brief.to_owned() });
                }
                let initial_step = initial_emitted_step(home, &conv, worker.status, session_started_at);
                tail_transcript = worker.status == SwarmMemberStatus::Working || initial_step.is_none();
                self.swarm_workers.insert(
                    conv.clone(),
                    TrackedSwarmWorker {
                        status: worker.status,
                        last_detail: detail,
                        last_tool: worker.last_tool.clone(),
                        emitted_step: initial_step,
                        open_tools: HashMap::new(),
                        pending_calls: Vec::new(),
                    },
                );
            } else if let Some(tracked) = self.swarm_workers.get_mut(&conv) {
                let prev = tracked.status;
                let next = worker.status;
                if prev != next {
                    match (prev, next) {
                        (SwarmMemberStatus::Waiting | SwarmMemberStatus::Killed, SwarmMemberStatus::Working) => {
                            tail_transcript = true;
                            tracked.last_detail = worker.activity.clone();
                            tracked.last_tool = worker.last_tool.clone();
                            events.push(DriverEvent::RuntimeTaskResumed(DriverRuntimeTaskUpdate {
                                id: id.clone(),
                                status: Some(RuntimeTaskStatus::Running),
                                detail: worker.activity.clone(),
                                last_tool_name: worker.last_tool.clone(),
                                ..DriverRuntimeTaskUpdate::status(id.clone(), RuntimeTaskStatus::Running)
                            }));
                        }
                        (SwarmMemberStatus::Working, SwarmMemberStatus::Waiting) => {
                            tail_transcript = true;
                            let (status, detail) = if let Some(fail) = &worker.failure {
                                (RuntimeTaskStatus::Failed, Some(fail.text.clone()))
                            } else {
                                (RuntimeTaskStatus::Completed, worker.latest_post.clone().or_else(|| Some("Waiting on swarm board".into())))
                            };
                            tracked.last_detail = detail.clone();
                            events.push(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate {
                                id: id.clone(),
                                status: Some(status),
                                detail,
                                ..DriverRuntimeTaskUpdate::status(id.clone(), status)
                            }));
                        }
                        (_, SwarmMemberStatus::Killed) => {
                            tail_transcript = prev == SwarmMemberStatus::Working;
                            events.push(DriverEvent::RuntimeTaskCompleted(DriverRuntimeTaskUpdate::status(
                                id.clone(),
                                RuntimeTaskStatus::Stopped,
                            )));
                        }
                        _ => {}
                    }
                    tracked.status = next;
                } else if next == SwarmMemberStatus::Working {
                    tail_transcript = true;
                    if worker.activity != tracked.last_detail || worker.last_tool != tracked.last_tool {
                        tracked.last_detail = worker.activity.clone();
                        tracked.last_tool = worker.last_tool.clone();
                        events.push(DriverEvent::RuntimeTaskUpdated(DriverRuntimeTaskUpdate {
                            id: id.clone(),
                            status: None,
                            detail: worker.activity.clone(),
                            last_tool_name: worker.last_tool.clone(),
                            ..DriverRuntimeTaskUpdate::status(id.clone(), RuntimeTaskStatus::Running)
                        }));
                    }
                }
            }
            if tail_transcript && let Some(tracked) = self.swarm_workers.get_mut(&conv) {
                let floor = if newly_added && worker.status == SwarmMemberStatus::Working { Some(session_started_at - 5) } else { None };
                events.extend(tail_worker_transcript(home, &conv, &id, tracked, floor));
            }
        }
        events
    }
}

fn initial_emitted_step(home: &Path, conv: &str, status: SwarmMemberStatus, session_started_at: i64) -> Option<u64> {
    if status == SwarmMemberStatus::Working {
        return None;
    }
    let path = swarm::member_transcript_path(home, conv);
    let meta = std::fs::metadata(&path).ok()?;
    if meta.len() > MAX_WORKER_TRANSCRIPT_BYTES {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    let mut max_step = None;
    let mut any_new = false;
    for line in text.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if let Some(step) = entry.get("step_index").and_then(Value::as_u64) {
            max_step = Some(max_step.map_or(step, |cur: u64| cur.max(step)));
        }
        if let Some(ts) = entry.get("created_at").and_then(Value::as_str).and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            && ts.timestamp() >= session_started_at
        {
            any_new = true;
        }
    }
    if any_new { None } else { max_step }
}

fn tail_worker_transcript(
    home: &Path,
    conv: &str,
    task_id: &str,
    tracked: &mut TrackedSwarmWorker,
    min_timestamp: Option<i64>,
) -> Vec<DriverEvent> {
    let path = swarm::member_transcript_path(home, conv);
    let Ok(meta) = std::fs::metadata(&path) else { return Vec::new() };
    if meta.len() > MAX_WORKER_TRANSCRIPT_BYTES {
        return Vec::new();
    }
    let Ok(data) = std::fs::read_to_string(path) else { return Vec::new() };
    let mut events = Vec::new();
    for line in data.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(step) = serde_json::from_str::<Value>(line) else { continue };
        let Some(step_index) = step.get("step_index").and_then(Value::as_u64) else { continue };
        if tracked.emitted_step.is_some_and(|seen| step_index <= seen) {
            continue;
        }
        // On a daemon restart with an active worker, skip pre-session history steps.
        if let Some(min_ts) = min_timestamp
            && let Some(ts) = step.get("created_at").and_then(Value::as_str).and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            && ts.timestamp() < min_ts
        {
            tracked.emitted_step = Some(step_index);
            continue;
        }
        let step_type = step.get("type").and_then(Value::as_str).unwrap_or_default();
        let status = step.get("status").and_then(Value::as_str).unwrap_or_default();
        match step_type {
            "PLANNER_RESPONSE" => {
                if status == "RUNNING" {
                    break;
                }
                let content = step.get("content").and_then(Value::as_str).unwrap_or_default().trim();
                let thinking = step.get("thinking").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
                if !content.is_empty() || thinking.is_some() {
                    events.push(DriverEvent::SubagentOnly {
                        task_id: task_id.to_owned(),
                        event: Box::new(DriverEvent::MessageCompleted {
                            message_id: format!("{conv}:{step_index}"),
                            origin: EventOrigin::Root,
                            text: content.to_owned(),
                            thinking,
                        }),
                    });
                }
                tracked.pending_calls.clear();
                for (n, call) in step.get("tool_calls").and_then(Value::as_array).into_iter().flatten().enumerate() {
                    let Some(name) = call.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
                    let args = call.get("args").and_then(Value::as_object).map(tools::decode_args).unwrap_or(Value::Null);
                    let (koko_name, input) = tools::normalize(name, &args, |_| None);
                    if tools::reads_own_mcp_schema(&koko_name, &input) {
                        continue;
                    }
                    let call_id = format!("agy:{conv}:{step_index}.{n}");
                    tracked.pending_calls.push((call_id.clone(), name.to_owned()));
                    tracked.open_tools.insert(step_index + 1 + n as u64, call_id.clone());
                    events.push(DriverEvent::SubagentOnly {
                        task_id: task_id.to_owned(),
                        event: Box::new(DriverEvent::ToolStarted(ToolCall { id: call_id, name: koko_name, input, parent_id: None })),
                    });
                }
                tracked.emitted_step = Some(step_index);
            }
            "GENERIC" => {
                if status == "RUNNING" {
                    break;
                }
                let call_id = tracked
                    .open_tools
                    .remove(&step_index)
                    .or_else(|| (!tracked.pending_calls.is_empty()).then(|| tracked.pending_calls.remove(0).0));
                if let Some(tool_call_id) = call_id {
                    let output = step
                        .get("content")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| step.get("error").and_then(|e| e.as_str().or_else(|| e.get("message").and_then(Value::as_str))))
                        .unwrap_or_default()
                        .to_owned();
                    let is_error = status == "ERROR" || step.get("error").is_some_and(|e| !e.is_null()) || tools::exited_nonzero(&output);
                    events.push(DriverEvent::SubagentOnly {
                        task_id: task_id.to_owned(),
                        event: Box::new(DriverEvent::ToolCompleted { tool_call_id, output: Value::String(output), is_error }),
                    });
                }
                tracked.emitted_step = Some(step_index);
            }
            _ => {
                tracked.emitted_step = Some(step_index);
            }
        }
    }
    events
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
            if path.metadata().ok()?.len() > MAX_WORKER_TRANSCRIPT_BYTES {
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
        let mut idle_ticks = 0u8;
        loop {
            let poll_subagents = !router.launches.is_empty() || !router.active.is_empty();
            let poll_swarm = !router.swarm_launches.is_empty() || router.has_working_swarm_worker() || router.has_swarm;
            tokio::select! {
                _ = tx.closed() => break,
                event = source.recv() => {
                    let Some(event) = event else { break };
                    let session_bound = match &event {
                        DriverEvent::SessionBound { session_id, .. } => Some(session_id.clone()),
                        _ => None,
                    };
                    let routed = router.event(event);
                    if tx.send(routed).await.is_err() { break }
                    if let Some(session_id) = session_bound {
                        let home_check = home.clone();
                        if let Ok(exists) = tokio::task::spawn_blocking(move || swarm::has_swarm(&home_check, &session_id)).await
                            && exists
                        {
                            router.has_swarm = true;
                        }
                    }
                }
                _ = tick.tick(), if !router.parent.is_empty() && (poll_subagents || poll_swarm) => {
                    if poll_subagents {
                        router.launches.retain(|_, launch| launch.at.elapsed() < Duration::from_secs(120));
                        let skip = router.seen.difference(&router.active).cloned().collect();
                        let parent = router.parent.clone();
                        let home_snap = home.clone();
                        let Ok(rows) = tokio::task::spawn_blocking(move || snapshots(&home_snap, &parent, &skip, since)).await else { break };
                        for row in rows {
                            for event in router.observe(row) {
                                if tx.send(event).await.is_err() { return }
                            }
                        }
                    }
                    if poll_swarm {
                        router.swarm_launches.retain(|_, launch| launch.at.elapsed() < Duration::from_secs(120));
                        let busy_swarm = !router.swarm_launches.is_empty() || router.has_working_swarm_worker();
                        let should_poll = if busy_swarm {
                            idle_ticks = 0;
                            true
                        } else {
                            idle_ticks = idle_ticks.wrapping_add(1);
                            idle_ticks.is_multiple_of(3)
                        };
                        if should_poll {
                            let parent = router.parent.clone();
                            let home_swarm = home.clone();
                            let Ok(workers) = tokio::task::spawn_blocking(move || swarm::read_workers(&home_swarm, &parent)).await else { break };
                            if let Some(workers) = workers {
                                for event in router.observe_swarm(&home, workers, since) {
                                    if tx.send(event).await.is_err() { return }
                                }
                            }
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

    #[test]
    fn result_id_accepts_camel_and_snake_case() {
        let id = "d428df9b-ea39-46dc-868c-37cd8aae26ea";
        assert_eq!(result_id(&serde_json::json!({"conversationId": id})).as_deref(), Some(id));
        assert_eq!(result_id(&serde_json::json!({"conversation_id": id})).as_deref(), Some(id));
        assert_eq!(result_id(&serde_json::json!(format!("ok {{\"conversation_id\":\"{id}\"}}"))).as_deref(), Some(id));
    }

    #[test]
    fn swarm_worker_mirrors_transitions_and_tails_steps() {
        let home = std::env::temp_dir().join(format!("koko-swarm-mirror-{}", uuid::Uuid::new_v4()));
        let conv = "d428df9b-ea39-46dc-868c-37cd8aae26ea";
        let tr = swarm::member_transcript_path(&home, conv);
        std::fs::create_dir_all(tr.parent().unwrap()).unwrap();
        let now_rfc3339 = chrono::Utc::now().to_rfc3339();
        std::fs::write(
            &tr,
            format!(
                "{{\"step_index\":0,\"created_at\":\"{now_rfc3339}\",\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"Checking files\",\"tool_calls\":[{{\"name\":\"read_file\",\"args\":{{\"Path\":\"\\\"/tmp/x.rs\\\"\"}}}}]}}\n\
                 {{\"step_index\":1,\"created_at\":\"{now_rfc3339}\",\"type\":\"GENERIC\",\"status\":\"DONE\",\"content\":\"fn main() {{}}\"}}\n"
            ),
        )
        .unwrap();

        let mut router = Router { parent: "ec34f5b3-5e4e-41f1-8c05-37153f062dde".into(), ..Router::default() };
        router.event(DriverEvent::ToolStarted(ToolCall {
            id: "call-1".into(),
            name: "Task".into(),
            input: serde_json::json!({"swarm_add": true, "action": "add", "description": "parser", "subagent_type": "swarm", "prompt": "Own parser"}),
            parent_id: None,
        }));
        router.event(DriverEvent::ToolCompleted {
            tool_call_id: "call-1".into(),
            output: serde_json::json!({"conversation_id": conv}),
            is_error: false,
        });

        let since = chrono::Utc::now().timestamp() - 10;
        let start = router.observe_swarm(
            &home,
            vec![SwarmWorkerSnapshot {
                name: "parser".into(),
                role: "worker".into(),
                conversation_id: conv.into(),
                model: Some("gemini-helium-high".into()),
                status: SwarmMemberStatus::Working,
                activity: Some("Read x.rs".into()),
                last_tool: Some("read_file".into()),
                failure: None,
                brief: Some("Own parser".into()),
                latest_post: None,
            }],
            since,
        );
        assert!(
            matches!(&start[0], DriverEvent::RuntimeTaskStarted(t) if t.tool_call_id.as_deref() == Some("call-1") && t.provider_type.as_deref() == Some("swarm"))
        );
        assert!(matches!(&start[1], DriverEvent::SubagentPrompt { prompt, .. } if prompt == "Own parser"));
        assert!(
            start.iter().any(|ev| matches!(ev, DriverEvent::SubagentOnly { event, .. } if matches!(**event, DriverEvent::ToolStarted(_))))
        );
        assert!(
            start
                .iter()
                .any(|ev| matches!(ev, DriverEvent::SubagentOnly { event, .. } if matches!(**event, DriverEvent::ToolCompleted { .. })))
        );

        // Transition Working -> Waiting (Completed)
        let waited = router.observe_swarm(
            &home,
            vec![SwarmWorkerSnapshot {
                name: "parser".into(),
                role: "worker".into(),
                conversation_id: conv.into(),
                model: Some("gemini-helium-high".into()),
                status: SwarmMemberStatus::Waiting,
                activity: None,
                last_tool: None,
                failure: None,
                brief: Some("Own parser".into()),
                latest_post: Some("Done".into()),
            }],
            since,
        );
        assert!(matches!(&waited[0], DriverEvent::RuntimeTaskCompleted(u) if u.status == Some(RuntimeTaskStatus::Completed)));

        // Transition Waiting -> Working (Resumed)
        let resumed = router.observe_swarm(
            &home,
            vec![SwarmWorkerSnapshot {
                name: "parser".into(),
                role: "worker".into(),
                conversation_id: conv.into(),
                model: Some("gemini-helium-high".into()),
                status: SwarmMemberStatus::Working,
                activity: Some("Fixing review".into()),
                last_tool: Some("edit_file".into()),
                failure: None,
                brief: Some("Own parser".into()),
                latest_post: None,
            }],
            since,
        );
        assert!(matches!(&resumed[0], DriverEvent::RuntimeTaskResumed(u) if u.status == Some(RuntimeTaskStatus::Running)));

        // Transition Working -> Killed (Stopped)
        let killed = router.observe_swarm(
            &home,
            vec![SwarmWorkerSnapshot {
                name: "parser".into(),
                role: "worker".into(),
                conversation_id: conv.into(),
                model: Some("gemini-helium-high".into()),
                status: SwarmMemberStatus::Killed,
                activity: None,
                last_tool: None,
                failure: None,
                brief: Some("Own parser".into()),
                latest_post: None,
            }],
            since,
        );
        assert!(matches!(&killed[0], DriverEvent::RuntimeTaskCompleted(u) if u.status == Some(RuntimeTaskStatus::Stopped)));

        let _ = std::fs::remove_dir_all(home);
    }
}
