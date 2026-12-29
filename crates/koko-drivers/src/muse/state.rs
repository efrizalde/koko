//! What a Muse session is doing, folded from the host's notifications. [`State::on`] takes one frame and
//! returns what to do about it; it never talks to the process, so recorded frames can drive it in tests.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;

use koko_protocol::{
    ContextUsage, EventOrigin, NoticeLevel, PermissionMode, ProviderKind, ProviderUsage, RuntimeTaskCapabilities, RuntimeTaskKind,
    RuntimeTaskStats, RuntimeTaskStatus, StopReason, ToolCall, Usage,
};
use serde_json::{Value, json};

use super::items::{self, text};
use crate::catastrophic::{DeleteScope, catastrophic_delete};
use crate::{DriverEvent, DriverRuntimeTask, DriverRuntimeTaskUpdate, TurnAccounting, TurnAnchors};

/// Marks a task id as Muse's own, whose conversation Koko forwards to the agent's thread.
pub const TASK_PREFIX: &str = "muse:";

/// What the session does about a frame, in order.
#[derive(Debug)]
#[allow(clippy::large_enum_variant, reason = "nearly every action is an event, sent on at once")]
pub(super) enum Action {
    Emit(DriverEvent),
    /// Send this command; its answer is only logged.
    Command(&'static str, Value),
    /// Follow a subagent's own session.
    Follow(String),
    /// Read the events a delivery gap skipped, between two cursors.
    Fill {
        session: String,
        after: String,
        next: String,
    },
}

/// An approval Muse is waiting on.
#[derive(Debug, Clone)]
pub(super) struct Approval {
    pub requirement: Value,
    pub choices: Vec<Value>,
    /// The requirement already answered, and whether it was allowed. A command with several stages asks again for each.
    pub answered: Option<(Value, bool)>,
    /// What an answer for this session covers. `None` for a delete Koko asks about every time.
    key: Option<String>,
    /// A subagent asks, not the turn.
    of_agent: bool,
}

struct Item {
    revision: u64,
    kind: String,
    tool: String,
    /// The owner's task id, for an item of a subagent's own session.
    owner: Option<String>,
    shown: bool,
    /// Its row has its result. A command moved to the background ends its row before the command ends.
    settled: bool,
    streamed: bool,
}

/// A subagent, a workflow or a background command.
struct Task {
    active: bool,
    /// The session that owns it, which stop commands name.
    session: String,
    subagent: Option<String>,
    counted: Usage,
}

pub(super) struct Turn {
    pub id: String,
    started: Instant,
    usage: Usage,
    /// The session's cost when the turn began. `None` in a resumed session until Muse reports it: its count goes on
    /// from the earlier turns, which must not be charged again.
    cost_before: Option<f64>,
    /// Turns Muse started on its own that this one took over.
    joined: HashSet<String>,
}

impl Turn {
    /// Every native turn this one covers, the ones Muse runs first ahead.
    pub fn ids(&self) -> Vec<String> {
        self.joined.iter().chain([&self.id]).cloned().collect()
    }
}

pub(super) struct State {
    pub session: String,
    pub mode: PermissionMode,
    /// A Plan turn: nothing is allowed on the person's behalf, whatever the mode.
    pub plan: bool,
    pub server: Option<String>,
    pub turn: Option<Turn>,
    pub compacting: bool,
    pub approvals: HashMap<String, Approval>,
    /// Requests the person allowed for this session, by [`items::request_key`]. A mode change forgets them.
    pub remembered: HashSet<String>,
    pub questions: HashMap<String, Vec<Value>>,
    items: HashMap<String, Item>,
    tasks: HashMap<String, Task>,
    /// Subagent sessions being followed, with the task each belongs to.
    children: HashMap<String, String>,
    /// Launch rows no agent has been matched to yet: the item id and its tool.
    launches: VecDeque<(String, String)>,
    /// The session's cost so far, as Muse counts it.
    cost: Option<f64>,
    /// This session started here, so its cost began at zero.
    pub fresh: bool,
    deletes: DeleteScope,
    window: Option<u64>,
    /// The turn that ended last.
    last_turn: Option<String>,
}

fn count(value: &Value) -> u64 {
    value.as_u64().unwrap_or(0)
}

/// Muse's input count includes what it read from and wrote to the cache; Koko keeps the three apart.
fn usage(value: &Value) -> Usage {
    let read = value["cacheReadTokens"].as_u64().unwrap_or_else(|| count(&value["cachedTokens"]));
    let write = count(&value["cacheWriteTokens"]);
    Usage {
        input_tokens: count(&value["inputTokens"]).saturating_sub(read).saturating_sub(write),
        output_tokens: count(&value["outputTokens"]),
        cache_read_tokens: read,
        cache_write_tokens: write,
        reasoning_tokens: count(&value["reasoningTokens"]),
        ..Usage::default()
    }
}

fn add(total: &mut Usage, more: &Usage) {
    total.input_tokens += more.input_tokens;
    total.output_tokens += more.output_tokens;
    total.cache_read_tokens += more.cache_read_tokens;
    total.cache_write_tokens += more.cache_write_tokens;
    total.reasoning_tokens += more.reasoning_tokens;
}

fn notice(level: NoticeLevel, text: impl Into<String>, data: Option<Value>) -> Action {
    Action::Emit(DriverEvent::Notice { level, text: text.into(), data })
}

pub(super) fn task_id(item: &str) -> String {
    format!("{TASK_PREFIX}{item}")
}

impl State {
    pub fn new(mode: PermissionMode, server: Option<String>, deletes: DeleteScope) -> Self {
        Self {
            session: String::new(),
            mode,
            plan: false,
            server,
            turn: None,
            compacting: false,
            approvals: HashMap::new(),
            remembered: HashSet::new(),
            questions: HashMap::new(),
            items: HashMap::new(),
            tasks: HashMap::new(),
            children: HashMap::new(),
            launches: VecDeque::new(),
            cost: None,
            fresh: false,
            deletes,
            window: None,
            last_turn: None,
        }
    }

    pub fn begin(&mut self, id: String) {
        let cost_before = self.cost.or(self.fresh.then_some(0.0));
        let mut turn = Turn { id, started: Instant::now(), usage: Usage::default(), cost_before, joined: HashSet::new() };
        // A turn Muse started by itself may still be running: Muse queues this one behind it.
        if let Some(running) = self.turn.take() {
            turn.joined.extend(running.joined);
            turn.joined.insert(running.id);
        }
        self.turn = Some(turn);
    }

    /// The mode Muse was told. What was allowed for the session ends with the mode it was allowed in.
    pub fn set_posture(&mut self, mode: PermissionMode, plan: bool) {
        if self.mode != mode {
            self.remembered.clear();
        }
        self.mode = mode;
        self.plan = plan;
    }

    /// A turn Muse refused to start.
    pub fn abandon(&mut self, id: &str) {
        self.turn.take_if(|turn| turn.id == id);
    }

    /// Whether this turn is already over: a quick one can end before the command that began it is answered.
    pub fn ended(&self, id: &str) -> bool {
        self.last_turn.as_deref() == Some(id)
    }

    /// An answer that did not reach Muse: the request waits again.
    pub fn undecide(&mut self, id: &str) {
        if let Some(approval) = self.approvals.get_mut(id) {
            approval.answered = None;
        }
    }

    /// The task and session a stop command names: `(session, subagent id, item id)`.
    pub fn stoppable(&self, id: &str) -> Option<(String, Option<String>, String)> {
        let item = id.strip_prefix(TASK_PREFIX)?;
        self.tasks.get(item).map(|task| (task.session.clone(), task.subagent.clone(), item.to_owned()))
    }

    /// One frame from the host.
    pub fn on(&mut self, method: &str, params: &Value) -> Vec<Action> {
        let mut out = Vec::new();
        if method == "usage/changed" {
            if let Some(limits) = super::account::usage_limits(params) {
                out.push(Action::Emit(DriverEvent::UsageUpdated(ProviderUsage {
                    context: None,
                    limits: Some(limits),
                    prompt_cache: None,
                })));
            }
            return out;
        }
        let Some(session) = params["sessionId"].as_str() else { return out };
        let owner = self.children.get(session).cloned();
        if session != self.session && owner.is_none() {
            return out;
        }
        match method {
            "item/started" | "item/updated" | "item/completed" => self.item(session, owner, &params["item"], &mut out),
            "item/delta" => self.delta(params, &mut out),
            "view/gap" => {
                if let (Some(after), Some(next)) = (text(&params["after"]), text(&params["next"])) {
                    out.push(Action::Fill { session: session.into(), after, next });
                }
            }
            // The rest is about the conversation itself; a subagent's own turns are its task's business.
            _ if owner.is_some() => {}
            "turn/started" => self.turn_started(params, &mut out),
            "turn/completed" => self.turn_completed(params, &mut out),
            "session/tokenUsage" => self.tokens(params),
            "session/contextUsage" => {
                self.window = params["windowTokens"].as_u64().filter(|window| *window > 0).or(self.window);
                if let (Some(used_tokens), Some(window_tokens)) = (params["usedTokens"].as_u64(), self.window) {
                    let context = Some(ContextUsage { used_tokens, window_tokens });
                    out.push(Action::Emit(DriverEvent::UsageUpdated(ProviderUsage { context, limits: None, prompt_cache: None })));
                }
            }
            "session/todoListChanged" => {
                let id = format!("muse-todos-{}", params["revision"]);
                let call = ToolCall { id: id.clone(), name: "TodoWrite".into(), input: items::todos(params), parent_id: None };
                out.push(Action::Emit(DriverEvent::ToolStarted(call)));
                out.push(Action::Emit(DriverEvent::ToolCompleted { tool_call_id: id, output: json!("Todos updated"), is_error: false }));
            }
            "turn/retryScheduled" | "turn/modelRetryScheduled" => out.push(retry(params)),
            "session/modelRouteUnserved" => {
                let model = text(&params["modelId"]).unwrap_or_else(|| "The selected model".into());
                out.push(notice(NoticeLevel::Warning, format!("{model} isn't available to this account. Choose another model."), None));
            }
            "approval/requested" => self.approval_requested(params, &mut out),
            "approval/updated" => self.approval_updated(params, &mut out),
            "approval/resolved" => {
                if let Some(id) = params["approvalId"].as_str()
                    && self.approvals.remove(id).is_some_and(|approval| approval.answered.is_none())
                {
                    // Nobody here answered: keep who actually ended it. A policy
                    // denial is automatic review blocking the call, a system
                    // resolution is a system abort, neither is a user decline.
                    // Only the conclusion is kept, never review internals.
                    let cause = if params["decision"] == "timedOut" {
                        "timed out"
                    } else if params["policyResult"] == "deny" {
                        "auto-blocked"
                    } else if params["resolvedBy"] == "system" {
                        "system abort"
                    } else {
                        "withdrawn by provider"
                    };
                    out.push(Action::Emit(DriverEvent::PermissionWithdrawn { request_id: id.into(), cause: Some(cause.into()) }));
                }
            }
            "userInput/requested" => {
                let questions = params["questions"].as_array().cloned().unwrap_or_default();
                if let Some(id) = params["userInputId"].as_str() {
                    let input = items::question_card(&questions);
                    let summary = text(&input["questions"][0]["question"]).unwrap_or_else(|| "Answer Muse's question".into());
                    self.questions.insert(id.into(), questions);
                    out.push(Action::Emit(DriverEvent::PermissionRequest {
                        request_id: id.into(),
                        tool_call_id: None,
                        tool_name: "AskUserQuestion".into(),
                        input,
                        summary,
                        suggestions: Vec::new(),
                    }));
                }
            }
            "userInput/settled" => {
                if let Some(id) = params["userInputId"].as_str()
                    && self.questions.remove(id).is_some()
                {
                    let cause = if params["outcome"] == "timedOut" { "timed out" } else { "withdrawn by provider" };
                    out.push(Action::Emit(DriverEvent::PermissionWithdrawn { request_id: id.into(), cause: Some(cause.into()) }));
                }
            }
            _ => {}
        }
        out
    }

    fn turn_started(&mut self, params: &Value, out: &mut Vec<Action>) {
        let Some(id) = text(&params["turnId"]) else { return };
        match self.turn.as_mut() {
            Some(turn) if turn.id == id => {}
            Some(turn) => {
                turn.joined.insert(id);
            }
            // Background work finished and Muse picked the conversation up again without a message.
            None => {
                self.begin(id);
                out.push(Action::Emit(DriverEvent::ResponseStarted));
            }
        }
    }

    fn tokens(&mut self, params: &Value) {
        if let Some(cost) = params["cumulative"]["cost"]["usd"].as_f64().filter(|cost| cost.is_finite()) {
            self.cost = Some(cost);
        }
        let Some(turn) = self.turn.as_mut() else { return };
        if params["turnId"].as_str().is_some_and(|id| id == turn.id || turn.joined.contains(id)) {
            add(&mut turn.usage, &usage(&params["usage"]));
        }
    }

    fn turn_completed(&mut self, params: &Value, out: &mut Vec<Action>) {
        let id = params["turnId"].as_str().unwrap_or_default();
        if self.turn.as_ref().is_none_or(|turn| turn.id != id) {
            return;
        }
        let Some(turn) = self.turn.take() else { return };
        self.last_turn = Some(turn.id.clone());
        // A subagent can outlive the turn and still be waiting for its answer.
        let (kept, over): (HashMap<_, _>, HashMap<_, _>) = self.approvals.drain().partition(|(_, approval)| approval.of_agent);
        self.approvals = kept;
        for id in over.into_keys().chain(self.questions.drain().map(|(id, _)| id)) {
            out.push(Action::Emit(DriverEvent::PermissionWithdrawn { request_id: id, cause: Some("turn ended".into()) }));
        }
        let duration_ms = params["durationMs"].as_u64().unwrap_or_else(|| turn.started.elapsed().as_millis() as u64);
        let cost_usd = self.cost.zip(turn.cost_before).map(|(cost, before)| (cost - before).max(0.0));
        let anchors = TurnAnchors { turn_id: Some(turn.id.clone()), previous_end: Some(turn.id) };
        if params["terminal"] == "failed" {
            let error = &params["error"];
            let said = text(&error["message"]).or_else(|| text(&params["reason"])).unwrap_or_else(|| "Muse Code's turn failed.".into());
            let accounting = Some(Box::new(TurnAccounting { usage: turn.usage, cost_usd, duration_ms, partial: true }));
            let problem = match error["kind"].as_str() {
                Some("authRequired") => Some(crate::failure::signed_out_problem(ProviderKind::Muse, &said)),
                _ if !error["quota"].is_null() => Some(crate::failure::rate_limited_problem(ProviderKind::Muse, &said)),
                _ => crate::failure::classify(ProviderKind::Muse, &said),
            };
            out.push(Action::Emit(DriverEvent::TurnFailed { error: said, problem, accounting }));
            return;
        }
        let cancelled = params["terminal"] == "cancelled";
        out.push(Action::Emit(DriverEvent::TurnCompleted {
            stop_reason: if cancelled { StopReason::Interrupted } else { StopReason::Completed },
            usage: turn.usage,
            cost_usd,
            duration_ms,
            anchors,
            partial: cancelled,
        }));
    }

    // ---- items ----

    fn delta(&mut self, params: &Value, out: &mut Vec<Action>) {
        let (Some(id), Some(delta)) = (params["itemId"].as_str(), params["delta"].as_str().filter(|delta| !delta.is_empty())) else {
            return;
        };
        let Some(item) = self.items.get_mut(id) else { return };
        let field = params["field"].as_str().unwrap_or("text");
        let (message_id, origin) = (id.to_owned(), EventOrigin::Root);
        let event = match item.kind.as_str() {
            "agentMessage" if field == "text" => DriverEvent::TextDelta { message_id, origin, delta: delta.into() },
            "reasoning" => {
                // Each summary is a paragraph of its own.
                let first = field.strip_prefix("summary.").is_none_or(|index| index == "0");
                let delta = if item.streamed || first { delta.to_owned() } else { format!("\n\n{delta}") };
                DriverEvent::ThinkingDelta { message_id, origin, delta }
            }
            "toolCall" | "userShell" if item.shown && !item.settled && matches!(field, "output" | "visibleOutput") => {
                DriverEvent::ToolOutputDelta { tool_call_id: message_id, delta: delta.into() }
            }
            _ => return,
        };
        item.streamed = true;
        let owner = item.owner.clone();
        out.push(for_owner(owner.as_deref(), event));
    }

    fn item(&mut self, session: &str, owner: Option<String>, item: &Value, out: &mut Vec<Action>) {
        let (Some(id), Some(kind)) = (item["itemId"].as_str(), item["kind"].as_str()) else { return };
        let revision = item["revision"].as_u64().unwrap_or(0);
        let known = self.items.entry(id.to_owned()).or_insert_with(|| Item {
            revision: 0,
            kind: kind.to_owned(),
            tool: String::new(),
            owner: owner.clone(),
            shown: false,
            settled: false,
            streamed: false,
        });
        // A frame can arrive twice (a gap filled from history); only a newer one says anything.
        if revision <= known.revision {
            return;
        }
        known.revision = revision;
        if let Some(tool) = item["tool"].as_str() {
            known.tool = tool.to_owned();
        }
        let running = item["status"] == "inProgress";
        let owner = owner.as_deref();
        match kind {
            "agentMessage" if !running => {
                if let Some(said) = item["text"].as_str().filter(|said| !said.trim().is_empty()) {
                    let event = DriverEvent::MessageCompleted {
                        message_id: id.into(),
                        origin: EventOrigin::Root,
                        text: said.into(),
                        thinking: None,
                    };
                    out.push(for_owner(owner, event));
                }
            }
            "reasoning" if !running => {
                let summary: Vec<String> = item["summary"].as_array().into_iter().flatten().filter_map(text).collect();
                let (summary, streamed) = (summary.join("\n\n"), known.streamed);
                if !streamed && !summary.is_empty() {
                    let event = DriverEvent::ThinkingDelta { message_id: id.into(), origin: EventOrigin::Root, delta: summary };
                    out.push(for_owner(owner, event));
                }
                out.push(for_owner(owner, DriverEvent::ThinkingCompleted { message_id: id.into(), origin: EventOrigin::Root }));
            }
            "toolCall" | "userShell" => self.tool(session, owner, id, item, running, out),
            "webSearch" => {
                known.tool = "web_search".into();
                self.tool(session, owner, id, item, running, out);
            }
            "subagent" | "workflow" => self.agent(session, owner, id, item, out),
            "compaction" if owner.is_none() => self.compaction(item, running, out),
            "systemNotice" if !running && owner.is_none() => {
                if let Some(said) = text(&item["message"]).or_else(|| text(&item["text"])).or_else(|| text(&item["fallbackText"])) {
                    let level = match item["noticeSeverity"].as_str() {
                        Some("error") => NoticeLevel::Error,
                        Some("warning") => NoticeLevel::Warning,
                        _ => NoticeLevel::Info,
                    };
                    out.push(notice(level, said, None));
                }
            }
            "hookRun" if owner.is_none() && item["status"] == "failed" => {
                let why = text(&item["failureReason"]).or_else(|| text(&item["fallbackText"])).unwrap_or_else(|| "no reason given".into());
                out.push(notice(NoticeLevel::Warning, format!("A Muse hook failed: {why}"), None));
            }
            "agentMessage" | "reasoning" | "compaction" | "systemNotice" | "hookRun" => {}
            // The prompt itself, Muse's own reminder agents, and records of what other items already show.
            "userMessage"
            | "reminderChild"
            | "subagentInput"
            | "subagentResult"
            | "bodyCompletion"
            | "earlierHistory"
            | "sideChat"
            | "backgroundTerminalCompletion"
            | "monitorFeed"
            | "scheduledFire"
            | "overdueNotice"
            | "peerMessage"
            | "damagedRange" => {}
            _ => crate::diagnostics::record_unrecognized("muse", kind, item),
        }
    }

    fn tool(&mut self, session: &str, owner: Option<&str>, id: &str, item: &Value, running: bool, out: &mut Vec<Action>) {
        let Some(known) = self.items.get_mut(id) else { return };
        if items::HIDDEN_TOOLS.contains(&known.tool.as_str()) {
            return;
        }
        let shell = items::is_shell(&known.tool) || item["kind"] == "userShell";
        let mut started = false;
        if !known.shown {
            known.shown = true;
            started = true;
            let args = match item["commandText"].as_str() {
                Some(command) => json!({ "command": command }),
                None => items::arguments(item["args"].as_str()),
            };
            let (name, input) = items::tool_call(if shell { "bash" } else { &known.tool }, args);
            if items::LAUNCH_TOOLS.contains(&known.tool.as_str()) {
                self.launches.push_back((id.to_owned(), known.tool.clone()));
            }
            out.push(for_owner(owner, DriverEvent::ToolStarted(ToolCall { id: id.into(), name, input, parent_id: None })));
        }
        let Some(known) = self.items.get_mut(id) else { return };
        if running {
            if !started && shell && !known.settled && items::runs_in_background(item) {
                known.settled = true;
                let title = text(&item["bashTitle"]).or_else(|| text(&items::arguments(item["args"].as_str())["command"]));
                self.background(session, owner, id, title.unwrap_or_else(|| "Background command".into()), out);
            }
            return;
        }
        let failed = items::is_error(item);
        if !known.settled {
            known.settled = true;
            let output = items::tool_output(shell, item);
            out.push(for_owner(owner, DriverEvent::ToolCompleted { tool_call_id: id.into(), output, is_error: failed }));
            // A launch that failed starts no agent for its row.
            if failed {
                self.launches.retain(|(launch, _)| launch != id);
            }
        } else if let Some(task) = self.tasks.get_mut(id).filter(|task| task.active) {
            task.active = false;
            let mut update = DriverRuntimeTaskUpdate::status(task_id(id), ended(item, failed));
            update.detail = items::tool_output(true, item)["content"].as_str().and_then(last_line);
            out.push(Action::Emit(DriverEvent::RuntimeTaskCompleted(update)));
        }
    }

    /// A command the turn no longer waits for: its row ends, and a task follows the command itself.
    fn background(&mut self, session: &str, owner: Option<&str>, id: &str, title: String, out: &mut Vec<Action>) {
        let output = json!({ "content": "Running in the background", "status": "background" });
        out.push(for_owner(owner, DriverEvent::ToolCompleted { tool_call_id: id.into(), output, is_error: false }));
        self.tasks.insert(id.to_owned(), Task { active: true, session: session.into(), subagent: None, counted: Usage::default() });
        out.push(Action::Emit(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
            id: task_id(id),
            kind: RuntimeTaskKind::Process,
            status: RuntimeTaskStatus::Running,
            title: crate::background_command_label(&title).to_owned(),
            detail: None,
            provider_type: Some("shell".into()),
            parent_id: owner.map(str::to_owned),
            tool_call_id: Some(id.into()),
            provider_thread_id: None,
            model: None,
            effort: None,
            backgrounded: true,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities { stop: true, background: false },
        })));
    }

    /// A subagent or a workflow: a task of its own, with its conversation in its own thread.
    fn agent(&mut self, session: &str, owner: Option<&str>, id: &str, item: &Value, out: &mut Vec<Action>) {
        let workflow = item["kind"] == "workflow";
        let status = match (item["status"].as_str(), item["controlStatus"].as_str()) {
            (Some("inProgress"), Some("resultReady" | "closing" | "closed")) => RuntimeTaskStatus::Completed,
            (Some("inProgress"), _) => RuntimeTaskStatus::Running,
            (Some("completed"), _) => RuntimeTaskStatus::Completed,
            (Some("cancelled"), _) => RuntimeTaskStatus::Stopped,
            _ => RuntimeTaskStatus::Failed,
        };
        let running = status == RuntimeTaskStatus::Running;
        let total = usage(&item["usage"]);
        let stats = RuntimeTaskStats {
            duration_ms: item["durationMs"].as_u64(),
            token_count: item["usage"]
                .is_object()
                .then(|| total.input_tokens + total.cache_read_tokens + total.cache_write_tokens + total.output_tokens),
            ..RuntimeTaskStats::default()
        };
        let mut was_active = true;
        if let Some(task) = self.tasks.get_mut(id) {
            was_active = std::mem::replace(&mut task.active, running);
        } else {
            let objective = text(&item["objective"]).or_else(|| text(&item["fallbackText"])).unwrap_or_default();
            let title = if workflow { text(&item["entryId"]) } else { None }
                .or_else(|| items::headline(&objective))
                .or_else(|| text(&item["role"]));
            let launch = if workflow { "workflow" } else { "subagent_spawn" };
            let row = self.launches.iter().position(|(_, tool)| tool == launch).and_then(|at| self.launches.remove(at)).map(|(row, _)| row);
            let subagent = text(&item["subagentId"]);
            self.tasks.insert(
                id.to_owned(),
                Task { active: running, session: session.into(), subagent: subagent.clone(), counted: Usage::default() },
            );
            if !objective.is_empty() && !workflow {
                out.push(Action::Emit(DriverEvent::SubagentPrompt { task_id: task_id(id), prompt: objective.clone() }));
            }
            out.push(Action::Emit(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                id: task_id(id),
                kind: RuntimeTaskKind::Agent,
                status: RuntimeTaskStatus::Running,
                title: title.unwrap_or_else(|| if workflow { "Workflow" } else { "Agent" }.into()),
                detail: last_line(&objective),
                provider_type: Some(if workflow { "workflow".into() } else { text(&item["role"]).unwrap_or_else(|| "agent".into()) }),
                parent_id: owner.map(str::to_owned),
                tool_call_id: row,
                provider_thread_id: text(&item["childSessionId"]),
                model: None,
                effort: None,
                backgrounded: false,
                last_tool_name: None,
                usage: None,
                stats: stats.clone(),
                // Muse stops a subagent by its id; a workflow has no such command here.
                capabilities: RuntimeTaskCapabilities { stop: subagent.is_some(), background: false },
            })));
        }
        if let Some(child) = text(&item["childSessionId"]).filter(|child| running && !self.children.contains_key(child)) {
            self.children.insert(child.clone(), task_id(id));
            out.push(Action::Follow(child));
        }
        self.count_agent(id, &total);
        let mut update = DriverRuntimeTaskUpdate::status(task_id(id), status);
        update.stats = Some(stats);
        if running {
            out.push(Action::Emit(if was_active {
                DriverEvent::RuntimeTaskUpdated(update)
            } else {
                DriverEvent::RuntimeTaskResumed(update)
            }));
        } else if was_active {
            update.detail = text(&item["result"]["summary"])
                .or_else(|| text(&item["finalSummary"]))
                .or_else(|| text(&item["failureReason"]))
                .and_then(|said| last_line(&said));
            out.push(Action::Emit(DriverEvent::RuntimeTaskCompleted(update)));
        }
        if workflow {
            self.workflow_agents(session, id, item, running, out);
        }
    }

    /// The agents inside a workflow. Muse reports their progress but not their conversations.
    fn workflow_agents(&mut self, session: &str, workflow: &str, item: &Value, running: bool, out: &mut Vec<Action>) {
        for (index, child) in item["children"].as_array().into_iter().flatten().enumerate() {
            let Some(child_id) = text(&child["childId"]) else { continue };
            let id = format!("{workflow}/{child_id}");
            let status = match child["terminal"].as_str() {
                // A failed attempt says so even when its own turn ended normally.
                Some("completed") if child["failureKind"].is_null() => RuntimeTaskStatus::Completed,
                Some("cancelled") => RuntimeTaskStatus::Stopped,
                Some(_) => RuntimeTaskStatus::Failed,
                None if running => RuntimeTaskStatus::Running,
                None => RuntimeTaskStatus::Stopped,
            };
            let active = status == RuntimeTaskStatus::Running;
            if !self.tasks.contains_key(&id) {
                self.tasks.insert(id.clone(), Task { active: true, session: session.into(), subagent: None, counted: Usage::default() });
                out.push(Action::Emit(DriverEvent::RuntimeTaskStarted(DriverRuntimeTask {
                    id: task_id(&id),
                    kind: RuntimeTaskKind::Agent,
                    status: RuntimeTaskStatus::Running,
                    title: text(&child["label"]).unwrap_or_else(|| format!("Agent {}", index + 1)),
                    detail: text(&child["phase"]),
                    provider_type: Some("workflow agent".into()),
                    parent_id: Some(task_id(workflow)),
                    tool_call_id: None,
                    provider_thread_id: None,
                    model: text(&child["modelId"]),
                    effort: None,
                    backgrounded: false,
                    last_tool_name: None,
                    usage: None,
                    stats: RuntimeTaskStats::default(),
                    capabilities: RuntimeTaskCapabilities::default(),
                })));
            }
            let Some(task) = self.tasks.get_mut(&id).filter(|task| task.active && !active) else { continue };
            task.active = false;
            let mut update = DriverRuntimeTaskUpdate::status(task_id(&id), status);
            update.detail = text(&child["failureReason"]);
            update.stats = Some(RuntimeTaskStats {
                duration_ms: child["durationMs"].as_u64(),
                token_count: child["totalTokens"].as_u64(),
                ..RuntimeTaskStats::default()
            });
            out.push(Action::Emit(DriverEvent::RuntimeTaskCompleted(update)));
        }
    }

    /// Muse repeats an agent's running total, so only what is new counts toward the turn.
    fn count_agent(&mut self, id: &str, total: &Usage) {
        let (Some(task), Some(turn)) = (self.tasks.get_mut(id), self.turn.as_mut()) else { return };
        let seen = std::mem::replace(&mut task.counted, total.clone());
        let more = Usage {
            input_tokens: total.input_tokens.saturating_sub(seen.input_tokens),
            output_tokens: total.output_tokens.saturating_sub(seen.output_tokens),
            cache_read_tokens: total.cache_read_tokens.saturating_sub(seen.cache_read_tokens),
            cache_write_tokens: total.cache_write_tokens.saturating_sub(seen.cache_write_tokens),
            reasoning_tokens: total.reasoning_tokens.saturating_sub(seen.reasoning_tokens),
            ..Usage::default()
        };
        add(&mut turn.usage, &more);
        turn.usage.other_input_tokens += more.input_tokens;
        turn.usage.other_output_tokens += more.output_tokens;
        turn.usage.other_cache_read_tokens += more.cache_read_tokens;
        turn.usage.other_cache_write_tokens += more.cache_write_tokens;
    }

    fn compaction(&mut self, item: &Value, running: bool, out: &mut Vec<Action>) {
        if running {
            out.push(notice(NoticeLevel::Info, "Compacting context…", None));
            return;
        }
        let compacted = item["status"] == "completed" && matches!(item["outcome"].as_str(), None | Some("compacted"));
        if compacted {
            out.push(notice(NoticeLevel::Info, crate::mcp_apps::CONTEXT_COMPACTED, None));
        }
        let why = text(&item["failureReason"]).or_else(|| text(&item["reason"]));
        if !std::mem::take(&mut self.compacting) {
            if !compacted && item["outcome"] != "noop" {
                let why = why.map(|why| format!(": {why}")).unwrap_or_default();
                out.push(notice(NoticeLevel::Warning, format!("Muse couldn't compact the conversation{why}"), None));
            }
            return;
        }
        out.push(Action::Emit(if compacted || item["outcome"] == "noop" || item["status"] == "cancelled" {
            DriverEvent::TurnCompleted {
                stop_reason: if item["status"] == "cancelled" { StopReason::Interrupted } else { StopReason::Completed },
                usage: usage(&item["summarizerUsage"]),
                cost_usd: None,
                duration_ms: item["durationMs"].as_u64().unwrap_or(0),
                anchors: TurnAnchors::default(),
                partial: false,
            }
        } else {
            DriverEvent::turn_failed(ProviderKind::Muse, why.unwrap_or_else(|| "Muse couldn't compact the conversation.".into()))
        }));
    }

    // ---- approvals ----

    fn approval_requested(&mut self, params: &Value, out: &mut Vec<Action>) {
        let Some(id) = text(&params["approvalId"]) else { return };
        let approval = Approval {
            requirement: params["currentRequirementId"].clone(),
            choices: params["availableChoices"].as_array().cloned().unwrap_or_default(),
            answered: None,
            key: text(&params["subject"]["command"])
                .is_none_or(|command| catastrophic_delete(&command, &self.deletes).is_none())
                .then(|| items::request_key(params)),
            of_agent: params["subagentOrigin"].is_object(),
        };
        let allowed = self.allows(params);
        self.approvals.insert(id.clone(), approval);
        if allowed && let Some(command) = self.decide(&id, true, false, None) {
            out.push(Action::Command("approval/decide", command));
            return;
        }
        let subject = &params["subject"];
        let tool = text(&params["toolName"]).or_else(|| text(&subject["toolName"])).unwrap_or_else(|| "tool".into());
        let (name, mut input) = items::tool_call(&tool, items::arguments(params["rawArgs"].as_str()));
        if !input.is_object() {
            input = json!({ "arguments": input });
        }
        if let Some(command) = text(&subject["command"]) {
            input["command"] = json!(command);
        }
        if let Some(path) = text(&subject["path"]) {
            input["file_path"] = json!(path);
        }
        if let Some(host) = text(&subject["host"]) {
            input["network"] = json!({ "host": host, "protocol": subject["protocol"] });
        }
        if let Some(reason) = text(&params["reviewerReason"]) {
            input["reason"] = json!(reason);
        }
        // Only what Muse itself types as a file read counts as read-only (Plan mode asks once for those).
        if subject["kind"] == "fileAccess" && subject["access"] == "read" {
            input["koko_tool_kind"] = json!("read");
        }
        let summary = crate::summarize_tool_call(&name, &input);
        out.push(Action::Emit(DriverEvent::PermissionRequest {
            request_id: id,
            tool_call_id: text(&params["itemId"]),
            tool_name: name,
            input,
            summary,
            suggestions: Vec::new(),
        }));
    }

    /// Whether the driver answers this request itself: what the person allowed for this session, and Koko's own
    /// tools, which ask the person themselves where they need to. Full access is the daemon's to answer: it records
    /// what it allows, and still asks before a destructive delete.
    fn allows(&self, params: &Value) -> bool {
        let of_koko = |tool: &str| {
            let of = tool.strip_prefix("mcp__").zip(self.server.as_deref()).and_then(|(tool, server)| tool.strip_prefix(server));
            of.is_some_and(|rest| rest.starts_with("__"))
        };
        let koko = params["subject"]["kind"] == "tool" && params["toolName"].as_str().is_some_and(of_koko);
        koko || (!self.plan && self.remembered.contains(&items::request_key(params)))
    }

    /// The next stage of a command the person already answered as a whole gets the same answer.
    fn approval_updated(&mut self, params: &Value, out: &mut Vec<Action>) {
        let Some(id) = params["approvalId"].as_str() else { return };
        let Some(approval) = self.approvals.get_mut(id) else { return };
        approval.requirement = params["currentRequirementId"].clone();
        approval.choices = params["availableChoices"].as_array().cloned().unwrap_or_default();
        let next_stage = approval.answered.as_ref().filter(|(answered, _)| *answered != approval.requirement).map(|(_, allowed)| *allowed);
        if let Some(allowed) = next_stage
            && let Some(command) = self.decide(id, allowed, false, None)
        {
            out.push(Action::Command("approval/decide", command));
        }
    }

    /// The `approval/decide` command for a decision, or `None` when Muse offered no such choice.
    pub fn decide(&mut self, id: &str, allow: bool, remember: bool, feedback: Option<&str>) -> Option<Value> {
        let session = self.session.clone();
        let approval = self.approvals.get_mut(id)?;
        let choice = items::choice(&approval.choices, allow)?;
        let mut command =
            json!({ "sessionId": session, "approvalId": id, "requirementId": approval.requirement, "choiceId": choice["choiceId"] });
        if let Some(feedback) = feedback.map(str::trim).filter(|feedback| !feedback.is_empty() && choice["acceptsFeedback"] == true) {
            command["feedback"] = json!(feedback);
        }
        approval.answered = Some((approval.requirement.clone(), allow));
        if allow && remember {
            self.remembered.extend(approval.key.clone());
        }
        Some(command)
    }
}

/// A finished command's status as a task.
fn ended(item: &Value, failed: bool) -> RuntimeTaskStatus {
    match item["status"].as_str() {
        Some("cancelled") => RuntimeTaskStatus::Stopped,
        _ if failed => RuntimeTaskStatus::Failed,
        _ => RuntimeTaskStatus::Completed,
    }
}

fn last_line(text: &str) -> Option<String> {
    text.lines().map(str::trim).rfind(|line| !line.is_empty()).map(|line| line.chars().take(240).collect())
}

/// An event of the conversation, or of a subagent's own thread.
fn for_owner(owner: Option<&str>, event: DriverEvent) -> Action {
    Action::Emit(match owner {
        Some(task_id) => DriverEvent::SubagentOnly { task_id: task_id.to_owned(), event: Box::new(event) },
        None => event,
    })
}

fn retry(params: &Value) -> Action {
    let cause = match (params["httpStatus"].as_u64(), params["errorKind"].as_str()) {
        (Some(status), _) => Some(format!("HTTP {status}")),
        (None, kind) => kind.map(str::to_owned),
    };
    let reason = text(&params["reason"]).unwrap_or_else(|| match cause {
        Some(cause) => format!("Model request failed ({cause})"),
        None => "Model request failed".into(),
    });
    let mut data = crate::retry_notice_data(&reason);
    // Muse counts the first request as attempt 1; Koko's clients count retries.
    data["retry"] = json!({
        "attempt": params["attempt"],
        "max_retries": params["maxAttempts"].as_u64().map(|most| most.saturating_sub(1)),
        "retry_delay_ms": params["retryDelayMs"],
    });
    notice(NoticeLevel::Warning, reason, Some(data))
}
