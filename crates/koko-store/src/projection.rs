//! Fold a thread's event log into the transcript clients render.

use koko_protocol::*;
use serde_json::Value;

// Older Codex resume notifications could register the root as its own child
// before binding. Repair the read projection without rewriting event history.
fn root_sessions(events: &[ThreadEvent]) -> std::collections::HashSet<(ThreadId, String)> {
    events
        .iter()
        .filter_map(|event| match &event.payload {
            EventPayload::ProviderSessionBound { session_id, .. } => Some((event.thread_id, session_id.clone())),
            _ => None,
        })
        .collect()
}

fn is_root_task(task: &RuntimeTask, roots: &std::collections::HashSet<(ThreadId, String)>) -> bool {
    task.kind == RuntimeTaskKind::Agent && task.provider_thread_id.as_ref().is_some_and(|id| roots.contains(&(task.thread_id, id.clone())))
}

/// The stable identity a retry or reconnect warning merges under
/// (`kind` + failure `key` in its data), when it carries one.
fn retry_identity(data: Option<&Value>) -> Option<(&str, &str)> {
    let data = data?;
    let kind = data.get("kind")?.as_str()?;
    if !matches!(kind, "provider_retry" | "stream_reconnect") {
        return None;
    }
    Some((kind, data.get("key")?.as_str()?))
}

/// Settled tool results larger than this stay in SQLite until a client asks
/// for the specific call. The cached projection keeps a flag, not the bytes.
pub const LARGE_TOOL_OUTPUT_BYTES: usize = 2048;

fn json_string_bytes(value: &str) -> usize {
    value.chars().fold(2usize, |size, character| {
        size.saturating_add(match character {
            '"' | '\\' | '\u{08}' | '\u{0c}' | '\n' | '\r' | '\t' => 2,
            character if character <= '\u{1f}' => 6,
            character => character.len_utf8(),
        })
    })
}

pub fn json_payload_bytes(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(value) => {
            if *value {
                4
            } else {
                5
            }
        }
        Value::Number(n) => n.to_string().len(),
        Value::String(s) => json_string_bytes(s),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .fold(2usize, |size, (index, item)| size.saturating_add(usize::from(index > 0)).saturating_add(json_payload_bytes(item))),
        Value::Object(map) => map.iter().enumerate().fold(2usize, |size, (index, (key, child))| {
            size.saturating_add(usize::from(index > 0))
                .saturating_add(json_string_bytes(key))
                .saturating_add(1)
                .saturating_add(json_payload_bytes(child))
        }),
    }
}

fn bounded_add(size: &mut usize, amount: usize, limit: usize) -> bool {
    *size = size.saturating_add(amount);
    *size > limit
}

fn json_string_exceeds(value: &str, size: &mut usize, limit: usize) -> bool {
    if bounded_add(size, 2, limit) {
        return true;
    }
    for character in value.chars() {
        let bytes = match character {
            '"' | '\\' | '\u{08}' | '\u{0c}' | '\n' | '\r' | '\t' => 2,
            character if character <= '\u{1f}' => 6,
            character => character.len_utf8(),
        };
        if bounded_add(size, bytes, limit) {
            return true;
        }
    }
    false
}

/// Count only until the omission threshold is crossed. Live completions can
/// contain tens of megabytes, so deciding to compact one must not scan the
/// entire value when its prefix already proves it is over the limit.
fn json_payload_exceeds(value: &Value, limit: usize) -> bool {
    fn walk(value: &Value, size: &mut usize, limit: usize) -> bool {
        match value {
            Value::Null => bounded_add(size, 4, limit),
            Value::Bool(value) => bounded_add(size, if *value { 4 } else { 5 }, limit),
            Value::Number(value) => bounded_add(size, value.to_string().len(), limit),
            Value::String(value) => json_string_exceeds(value, size, limit),
            Value::Array(items) => {
                if bounded_add(size, 1, limit) {
                    return true;
                }
                for (index, item) in items.iter().enumerate() {
                    if index > 0 && bounded_add(size, 1, limit) {
                        return true;
                    }
                    if walk(item, size, limit) {
                        return true;
                    }
                }
                bounded_add(size, 1, limit)
            }
            Value::Object(map) => {
                if bounded_add(size, 1, limit) {
                    return true;
                }
                for (index, (key, child)) in map.iter().enumerate() {
                    if index > 0 && bounded_add(size, 1, limit) {
                        return true;
                    }
                    if json_string_exceeds(key, size, limit) || bounded_add(size, 1, limit) || walk(child, size, limit) {
                        return true;
                    }
                }
                bounded_add(size, 1, limit)
            }
        }
    }

    let mut size = 0;
    walk(value, &mut size, limit)
}

pub fn should_omit_tool_output(output: &Value) -> bool {
    json_payload_exceeds(output, LARGE_TOOL_OUTPUT_BYTES)
}

/// Lookup state for a replay. It lives with the fold, so a cached fold can be
/// cloned and extended with newer events. Structural recovery rebuilds it.
#[derive(Default, Clone)]
struct TranscriptLookup {
    omit_tool_outputs: bool,
    rewind: RewindState,
    users: std::collections::HashSet<MessageId>,
    assistants: std::collections::HashMap<MessageId, Vec<usize>>,
    turns: std::collections::HashMap<TurnId, Vec<usize>>,
}
impl TranscriptLookup {
    fn extend(&mut self, rows: &[TranscriptEntry], start: usize) {
        for (index, row) in rows.iter().enumerate().skip(start) {
            match row {
                TranscriptEntry::User { id, .. } => {
                    self.users.insert(*id);
                }
                TranscriptEntry::Assistant { id, turn_id, .. } => {
                    self.assistants.entry(*id).or_default().push(index);
                    self.turns.entry(*turn_id).or_default().push(index);
                }
                TranscriptEntry::ToolCall { turn_id, .. } => {
                    self.turns.entry(*turn_id).or_default().push(index);
                }
                _ => {}
            }
        }
    }
    fn rebuild(&mut self, rows: &[TranscriptEntry]) {
        self.users.clear();
        self.assistants.clear();
        self.turns.clear();
        self.extend(rows, 0);
    }
}

#[derive(Default, Clone)]
pub struct TranscriptFold {
    pub(crate) find_index: crate::find::FindIndex,
    lookup: TranscriptLookup,
    out: Vec<TranscriptEntry>,
    turn_started_at: std::collections::HashMap<TurnId, chrono::DateTime<chrono::Utc>>,
    last_turn_id: Option<TurnId>,
    unscoped_assistant_message: Option<(TurnId, MessageId)>,
    roots: std::collections::HashSet<(ThreadId, String)>,
    streams: ToolStreams,
}

/// Turns a rewind removed, as the fold has seen them so far. Assistant text,
/// approval requests, and completions recorded after the rewind for one of
/// these turns are obsolete output that was still in flight when the rewind
/// committed: the fold skips them, so a rolled-back reply cannot reappear
/// on replay and a
/// page requests, and completions recorded after the rewind for one of these turns are
/// visuals, and completions recorded after the rewind for one of these turns are
/// obsolete output that was still in flight when the rewind committed: the
/// fold skips them, so a rolled-back reply cannot reappear on replay and a
/// late completion cannot empty a replacement that reused its message id.
/// Turns a rewind removed, as the fold has seen them so far. Assistant
/// text, images, and completions recorded after the rewind for one of
/// these turns are obsolete output still in flight when the rewind
/// committed: the fold skips them, so a rolled-back reply cannot
/// return on replay and a late completion cannot empty a replacement
/// that reused its message id.
/// Output recorded before the rewind stays: it is the rewound history.
#[derive(Default, Clone)]
struct RewindState {
    /// Turn ids in first-start order, for deriving the removed set of a
    /// rewind recorded before removed ids were kept on the event.
    order: Vec<TurnId>,
    removed: std::collections::HashSet<TurnId>,
}
impl RewindState {
    /// Record a rewind and return the turns it removed: the recorded ids
    /// when present, otherwise every turn that had started at or after the
    /// target when the rewind was recorded.
    fn record(&mut self, to_turn_id: TurnId, recorded: &[TurnId]) -> Vec<TurnId> {
        let removed: Vec<TurnId> = if recorded.is_empty() {
            match self.order.iter().position(|turn| *turn == to_turn_id) {
                Some(position) => self.order[position..].to_vec(),
                None => vec![to_turn_id],
            }
        } else {
            recorded.to_vec()
        };
        self.removed.extend(removed.iter().copied());
        removed
    }
    fn is_removed(&self, turn_id: Option<TurnId>, last_turn_id: Option<TurnId>) -> bool {
        turn_id.or(last_turn_id).is_some_and(|turn| self.removed.contains(&turn))
    }
}

/// Which tool invocations have a persisted output stream, kept by the fold so a
/// page needs no query to ask. A delta or completion belongs to the newest
/// start of its call ID, so a reused ID never lends its stream to an earlier
/// invocation. Deltas can also arrive just after the completion.
#[derive(Default, Clone)]
struct ToolStreams {
    /// The newest start of each call ID, and which of `DELTA` and `DONE` it has seen.
    latest: std::collections::HashMap<String, (EventSeq, u8)>,
    /// Starts that have both: only those can hydrate a stream.
    recoverable: std::collections::HashSet<EventSeq>,
}
impl ToolStreams {
    const DELTA: u8 = 1;
    const DONE: u8 = 2;

    fn saw(&mut self, id: &str, flag: u8) {
        if let Some((seq, seen)) = self.latest.get_mut(id) {
            *seen |= flag;
            if *seen == Self::DELTA | Self::DONE {
                self.recoverable.insert(*seq);
            }
        }
    }
}

impl TranscriptFold {
    pub fn omitting_tool_outputs() -> Self {
        Self { lookup: TranscriptLookup { omit_tool_outputs: true, ..TranscriptLookup::default() }, ..Self::default() }
    }

    pub fn apply(&mut self, ev: &ThreadEvent) {
        self.find_index.take();
        let start = self.out.len();
        // A retried message written again supersedes its old copy in place
        // in the row list, shifting indices the lookup holds.
        let superseding = matches!(&ev.payload, EventPayload::TurnStarted { message_id, .. }
            if self.out.iter().any(|row| matches!(row, TranscriptEntry::User { id, .. } if id == message_id)));
        apply_transcript_event(
            &mut self.out,
            &mut self.turn_started_at,
            &mut self.last_turn_id,
            &mut self.unscoped_assistant_message,
            &mut self.roots,
            ev,
            &mut self.lookup,
        );
        // Recovery can replace rows without changing length; resume/binding
        // only remove rows. Repeated root bindings need no full reindex.
        if superseding || self.out.len() < start || matches!(ev.payload, EventPayload::AssistantMessageBlocksRecovered { .. }) {
            self.lookup.rebuild(&self.out);
        } else {
            self.lookup.extend(&self.out, start);
        }
        match &ev.payload {
            EventPayload::ToolCallStarted { call, .. } => {
                self.streams.latest.insert(call.id.clone(), (ev.seq, 0));
            }
            EventPayload::ToolCallOutputDelta { tool_call_id, .. } => self.streams.saw(tool_call_id, ToolStreams::DELTA),
            EventPayload::ToolCallCompleted { tool_call_id, .. } => self.streams.saw(tool_call_id, ToolStreams::DONE),
            _ => {}
        }
    }

    /// Mark completed tool rows whose exact invocation has persisted output
    /// deltas and a persisted completion. The projection does not concatenate
    /// those deltas; clients fetch them through the sequence-bounded tool-output
    /// RPC. A turn failure can mark an unfinished row complete with a synthetic
    /// null output, which has no durable result to hydrate, so a row without
    /// a persisted completion is never marked. The answer comes from the fold,
    /// so it costs nothing per page and needs no index over the event log.
    pub fn mark_tool_streams_omitted(&self, entries: &mut [TranscriptEntry]) {
        for entry in entries {
            if let TranscriptEntry::ToolCall { seq, complete: true, stream_omitted, .. } = entry {
                *stream_omitted = self.streams.recoverable.contains(seq);
            }
        }
    }

    pub fn finish(self) -> Vec<TranscriptEntry> {
        self.out
    }

    /// The rows folded so far.
    pub fn rows(&self) -> &[TranscriptEntry] {
        &self.out
    }

    /// Remove and return the longest settled prefix of rows, for a consumer
    /// that writes rows out as it goes (thread export) instead of holding a
    /// whole long transcript in memory. A row is settled when nothing in its
    /// own turn can still change it: a completed message or tool call, a
    /// decided approval, an answered visual, a finished task or rotation.
    /// Rows of the most recent turn never drain, because late events of that
    /// turn (an unscoped continuation, a resume) still rewrite them, and the
    /// prefix stops at the first unsettled row, so order is preserved.
    ///
    /// A drained row is final for the caller: a rare late update aimed at it
    /// (an edited handoff, a re-answered visual, a task update after it
    /// finished) no longer lands. That is the trade a streaming export makes
    /// for bounded memory; the live projection never drains.
    pub fn drain_settled(&mut self) -> Vec<TranscriptEntry> {
        let Some(last_turn) = self.last_turn_id else { return Vec::new() };
        let mut count = 0;
        for row in &self.out {
            if entry_turn_id(row) == last_turn || !entry_settled(row) {
                break;
            }
            count += 1;
        }
        if count == 0 {
            return Vec::new();
        }
        self.find_index.take();
        let drained: Vec<TranscriptEntry> = self.out.drain(..count).collect();
        // Row indices moved: rebuild the assistant/turn index over what
        // stays. Seen user message ids stay seen, so a repeated prompt event
        // cannot re-add a drained row.
        self.lookup.assistants.clear();
        self.lookup.turns.clear();
        self.lookup.extend(&self.out, 0);
        let kept_turns: std::collections::HashSet<TurnId> = self.out.iter().map(entry_turn_id).collect();
        self.turn_started_at.retain(|turn, _| *turn == last_turn || kept_turns.contains(turn));
        if let Some(max_seq) = drained.iter().map(entry_seq).max() {
            self.streams.recoverable.retain(|seq| *seq > max_seq);
            self.streams.latest.retain(|_, (seq, _)| *seq > max_seq);
        }
        drained
    }
}

/// The turn a transcript row belongs to. Every row carries one; an imported
/// history row carries the nil turn.
fn entry_turn_id(row: &TranscriptEntry) -> TurnId {
    match row {
        TranscriptEntry::BrowserOpen { turn_id, .. }
        | TranscriptEntry::Visual { turn_id, .. }
        | TranscriptEntry::Image { turn_id, .. }
        | TranscriptEntry::User { turn_id, .. }
        | TranscriptEntry::Assistant { turn_id, .. }
        | TranscriptEntry::ToolCall { turn_id, .. }
        | TranscriptEntry::Approval { turn_id, .. }
        | TranscriptEntry::TurnSummary { turn_id, .. }
        | TranscriptEntry::RuntimeTask { turn_id, .. }
        | TranscriptEntry::Notice { turn_id, .. }
        | TranscriptEntry::Reverted { turn_id, .. }
        | TranscriptEntry::OutsideRepoChanged { turn_id, .. }
        | TranscriptEntry::OutsideEditsDetected { turn_id, .. }
        | TranscriptEntry::PullRequestLinked { turn_id, .. }
        | TranscriptEntry::Rotation { turn_id, .. }
        | TranscriptEntry::SessionCleared { turn_id, .. }
        | TranscriptEntry::SettingsChanged { turn_id, .. }
        | TranscriptEntry::ContextChanged { turn_id, .. }
        | TranscriptEntry::AgentUpdated { turn_id, .. }
        | TranscriptEntry::History { turn_id, .. }
        | TranscriptEntry::Forked { turn_id, .. }
        | TranscriptEntry::PalConsultation { turn_id, .. } => *turn_id,
    }
}

fn entry_seq(row: &TranscriptEntry) -> EventSeq {
    match row {
        TranscriptEntry::BrowserOpen { seq, .. }
        | TranscriptEntry::Visual { seq, .. }
        | TranscriptEntry::Image { seq, .. }
        | TranscriptEntry::User { seq, .. }
        | TranscriptEntry::Assistant { seq, .. }
        | TranscriptEntry::ToolCall { seq, .. }
        | TranscriptEntry::Approval { seq, .. }
        | TranscriptEntry::TurnSummary { seq, .. }
        | TranscriptEntry::RuntimeTask { seq, .. }
        | TranscriptEntry::Notice { seq, .. }
        | TranscriptEntry::Reverted { seq, .. }
        | TranscriptEntry::OutsideRepoChanged { seq, .. }
        | TranscriptEntry::OutsideEditsDetected { seq, .. }
        | TranscriptEntry::PullRequestLinked { seq, .. }
        | TranscriptEntry::Rotation { seq, .. }
        | TranscriptEntry::SessionCleared { seq, .. }
        | TranscriptEntry::SettingsChanged { seq, .. }
        | TranscriptEntry::ContextChanged { seq, .. }
        | TranscriptEntry::AgentUpdated { seq, .. }
        | TranscriptEntry::History { seq, .. }
        | TranscriptEntry::Forked { seq, .. }
        | TranscriptEntry::PalConsultation { seq, .. } => *seq,
    }
}

/// Whether a row can still be changed by an event of its own turn. See
/// [`TranscriptFold::drain_settled`].
fn entry_settled(row: &TranscriptEntry) -> bool {
    match row {
        TranscriptEntry::Assistant { complete, .. } | TranscriptEntry::ToolCall { complete, .. } => *complete,
        TranscriptEntry::Approval { decision, .. } => decision.is_some(),
        TranscriptEntry::RuntimeTask { task, .. } => !task.status.is_active(),
        TranscriptEntry::Visual { answer, .. } => answer.is_some(),
        TranscriptEntry::BrowserOpen { resolution, .. } => resolution.is_some(),
        TranscriptEntry::Rotation { pending, .. } => !pending,
        TranscriptEntry::PalConsultation { status, .. } => *status != PalConsultationStatus::Running,
        _ => true,
    }
}

/// Fold append-only runtime task events into one latest-state row per task.
pub fn project_runtime_tasks(events: &[ThreadEvent]) -> Vec<RuntimeTask> {
    use std::collections::hash_map::Entry;

    let roots = root_sessions(events);
    let mut tasks = std::collections::HashMap::<String, RuntimeTask>::new();
    for event in events {
        let (task, restarted) = match &event.payload {
            EventPayload::RuntimeTaskStarted { task } => (task, true),
            EventPayload::RuntimeTaskUpdated { task } | EventPayload::RuntimeTaskCompleted { task } => (task, false),
            _ => continue,
        };
        if is_root_task(task, &roots) {
            continue;
        }
        let mut task = task.clone();
        if task.started_seq == 0 {
            task.started_seq = event.seq;
        }
        task.updated_seq = event.seq;
        match tasks.entry(task.id.clone()) {
            Entry::Vacant(entry) => {
                entry.insert(task);
            }
            Entry::Occupied(mut entry) => {
                let current = entry.get();
                task.started_seq = match (current.started_seq, task.started_seq) {
                    (0, next) => next,
                    (current, 0) => current,
                    (current, next) => current.min(next),
                };
                let newer_by_sequence = task.updated_seq > current.updated_seq;
                let older_by_sequence = task.updated_seq < current.updated_seq && (task.updated_seq > 0 || current.updated_seq > 0);
                let newer = newer_by_sequence
                    || (!older_by_sequence && task.updated_seq == current.updated_seq && task.updated_at > current.updated_at);
                let tied_and_not_regressing = task.updated_seq == current.updated_seq
                    && task.updated_at == current.updated_at
                    && (current.status.is_active() || !task.status.is_active());
                let terminal_regression = !current.status.is_active() && task.status.is_active() && !restarted;
                if !terminal_regression && (newer || tied_and_not_regressing) {
                    entry.insert(task);
                }
            }
        }
    }
    let (active, recent): (Vec<_>, Vec<_>) = tasks.into_values().partition(|task| task.status.is_active());
    let mut ordered = order_runtime_group(active, false);
    ordered.extend(order_runtime_group(recent, true));
    ordered
}

/// Keep live rows in stable launch order and place children directly beneath
/// their parent. Recent rows use newest-first ordering. Progress ticks should
/// never make the Activity roster jump around.
fn order_runtime_group(tasks: Vec<RuntimeTask>, newest_first: bool) -> Vec<RuntimeTask> {
    let ids = tasks.iter().map(|task| task.id.clone()).collect::<std::collections::HashSet<_>>();
    let mut children = std::collections::HashMap::<String, Vec<RuntimeTask>>::new();
    for task in tasks {
        let parent = task.parent_id.as_ref().filter(|parent| ids.contains(*parent)).cloned().unwrap_or_default();
        children.entry(parent).or_default().push(task);
    }
    for siblings in children.values_mut() {
        siblings.sort_by(|left, right| {
            if newest_first {
                right
                    .updated_seq
                    .cmp(&left.updated_seq)
                    .then_with(|| right.updated_at.cmp(&left.updated_at))
                    .then_with(|| left.id.cmp(&right.id))
            } else {
                left.started_seq
                    .cmp(&right.started_seq)
                    .then_with(|| left.started_at.cmp(&right.started_at))
                    .then_with(|| left.id.cmp(&right.id))
            }
        });
    }

    fn append_branch(parent: &str, children: &mut std::collections::HashMap<String, Vec<RuntimeTask>>, out: &mut Vec<RuntimeTask>) {
        for task in children.remove(parent).unwrap_or_default() {
            let id = task.id.clone();
            out.push(task);
            append_branch(&id, children, out);
        }
    }

    let mut ordered = Vec::new();
    append_branch("", &mut children, &mut ordered);
    // A malformed provider cycle must not hide work from clients.
    let mut remaining = children.into_values().flatten().collect::<Vec<_>>();
    remaining.sort_by(|left, right| {
        left.started_seq.cmp(&right.started_seq).then_with(|| left.started_at.cmp(&right.started_at)).then_with(|| left.id.cmp(&right.id))
    });
    ordered.extend(remaining);
    ordered
}

pub fn project_thread_activity(thread_id: ThreadId, tasks: &[RuntimeTask]) -> ThreadActivitySummary {
    let mut summary = ThreadActivitySummary {
        thread_id,
        state: None,
        active_agents: 0,
        active_processes: 0,
        active_monitors: 0,
        active_children: 0,
        pending_request: None,
        pending_child_request: None,
    };
    for task in tasks.iter().filter(|task| task.status.is_active()) {
        match task.kind {
            RuntimeTaskKind::Agent => summary.active_agents += 1,
            RuntimeTaskKind::Process => summary.active_processes += 1,
            RuntimeTaskKind::Monitor => summary.active_monitors += 1,
        }
    }
    summary.state = if summary.active_agents > 0 {
        Some(ThreadActivityState::Working)
    } else if summary.active_processes > 0 || summary.active_monitors > 0 {
        Some(ThreadActivityState::Monitoring)
    } else {
        None
    };
    summary
}

pub fn project_transcript(events: &[ThreadEvent]) -> Vec<TranscriptEntry> {
    let mut fold = TranscriptFold::default();
    for ev in events {
        fold.apply(ev);
    }
    fold.finish()
}

fn apply_transcript_event(
    out: &mut Vec<TranscriptEntry>,
    turn_started_at: &mut std::collections::HashMap<TurnId, chrono::DateTime<chrono::Utc>>,
    last_turn_id: &mut Option<TurnId>,
    unscoped_assistant_message: &mut Option<(TurnId, MessageId)>,
    roots: &mut std::collections::HashSet<(ThreadId, String)>,
    ev: &ThreadEvent,
    lookup: &mut TranscriptLookup,
) {
    let mut last_turn_id_value = *last_turn_id;
    let mut unscoped_assistant_message_value = *unscoped_assistant_message;
    for ev in std::iter::once(ev) {
        let turn_id = ev.turn_id;
        if matches!(ev.payload, EventPayload::TurnStarted { .. })
            && let Some(turn_id) = turn_id
            && !lookup.rewind.order.contains(&turn_id)
        {
            lookup.rewind.order.push(turn_id);
        }
        // Obsolete assistant output for a rewound turn, recorded after the
        // rewind: skip only the text, approval requests, and completions.
        // Everything else (the rewind row, notices, task settlement) still
        // folds, and a fresh reply on a new turn is untouched even if it
        // reuses a message id.
        // rewind: skip only the text, page requests, and completions. Everything else (the
        // rewind: skip only the text, visuals, and completions. Everything else (the
        // rewind row, notices, task settlement) still folds, and a fresh
        // reply on a new turn is untouched even if it reuses a message id.
        // rewind: skip only the text, images, and completions. Everything
        // else (the rewind row, notices, task settlement) still folds, and
        // a fresh reply on a new turn is untouched even if it reuses an id.
        if matches!(
            ev.payload,
            EventPayload::AssistantTextDelta { .. }
                | EventPayload::ImageReceived { .. }
                | EventPayload::AssistantThinkingDelta { .. }
                | EventPayload::AssistantThinkingCompleted { .. }
                | EventPayload::AssistantMessageCompleted { .. }
                | EventPayload::AssistantMessageBlocksRecovered { .. }
                | EventPayload::ApprovalRequested { .. }
                | EventPayload::UserInputRequested { .. }
                | EventPayload::ApprovalAutoAllowed { .. }
                | EventPayload::BrowserOpenRequested { .. }
                | EventPayload::HtmlPublished { .. }
        ) && lookup.rewind.is_removed(turn_id, last_turn_id_value)
        {
            continue;
        }
        // Output after a settled segment is a late report's own segment;
        // the settled summary keeps its terminal answer.
        match &ev.payload {
            EventPayload::TurnStarted { message_id, message, interaction_mode } => {
                let Some(turn_id) = turn_id else { continue };
                // A retried user message that was already written, written
                // again under its own id: the new copy supersedes the old
                // one and the errors between them, so exactly one question
                // and the latest error show, even when this send then
                // fails. Only the current turn is touched: a copy behind a
                // newer question (a split batch reaching back) and a copy
                // already drained out of the fold stay as they are.
                if let Some(old) = out.iter().position(|row| matches!(row, TranscriptEntry::User { id, .. } if id == message_id)) {
                    if out[old + 1..].iter().any(|row| matches!(row, TranscriptEntry::User { .. })) { continue; }
                    let mut index = old;
                    out.retain(|row| {
                        let keep = !(index == old
                            || (index > old && matches!(row, TranscriptEntry::TurnSummary { error: Some(_), .. })));
                        index += 1;
                        keep
                    });
                } else if lookup.users.contains(message_id) {
                    continue;
                }
                last_turn_id_value = Some(turn_id);
                unscoped_assistant_message_value = None;
                turn_started_at.entry(turn_id).or_insert(ev.at);
                out.push(TranscriptEntry::User { id: *message_id, turn_id, seq: ev.seq, message: message.clone(), at: ev.at, interaction_mode: *interaction_mode, pal_mentions: Vec::new() });
            }
            EventPayload::MessageSteered { message_id, message }
            | EventPayload::AsyncQuestionsAnswered { message_id, message, .. } => {
                if lookup.users.contains(message_id) { continue; }
                let Some(turn_id) = turn_id else { continue };
                last_turn_id_value = Some(turn_id);
                unscoped_assistant_message_value = None;
                turn_started_at.entry(turn_id).or_insert(ev.at);
                out.push(TranscriptEntry::User { id: *message_id, turn_id, seq: ev.seq, message: message.clone(), at: ev.at, interaction_mode: Default::default(), pal_mentions: Vec::new() });
            }
            EventPayload::PalMentionSent { message_id, message, pal_mentions, .. } => {
                if lookup.users.contains(message_id) { continue; }
                let resolved_turn_id = turn_id.unwrap_or(*message_id);
                turn_started_at.entry(resolved_turn_id).or_insert(ev.at);
                out.push(TranscriptEntry::User {
                    id: *message_id,
                    turn_id: resolved_turn_id,
                    seq: ev.seq,
                    message: message.clone(),
                    at: ev.at,
                    interaction_mode: InteractionMode::Default,
                    pal_mentions: pal_mentions.clone(),
                });
            }
            EventPayload::PalConsultationStarted {
                consultation_id,
                source_message_id,
                pal_id,
                pal_name,
                pal_avatar,
                pal_hue,
                lane_thread_id,
                ..
            } => {
                if out.iter().any(|entry| matches!(entry, TranscriptEntry::PalConsultation { id, .. } if id == consultation_id)) {
                    continue;
                }
                let resolved_turn_id = turn_id.unwrap_or(*source_message_id);
                out.push(TranscriptEntry::PalConsultation {
                    id: *consultation_id,
                    source_message_id: *source_message_id,
                    turn_id: resolved_turn_id,
                    at: ev.at,
                    seq: ev.seq,
                    pal_id: *pal_id,
                    pal_name: pal_name.clone(),
                    pal_avatar: pal_avatar.clone(),
                    pal_hue: *pal_hue,
                    lane_thread_id: *lane_thread_id,
                    text: String::new(),
                    status: PalConsultationStatus::Running,
                    error: None,
                    duration_ms: None,
                    tools: Vec::new(),
                });
            }
            EventPayload::PalConsultationDelta { consultation_id, text_delta, tool_activity, .. } => {
                if let Some(TranscriptEntry::PalConsultation { text, tools, .. }) = out
                    .iter_mut()
                    .rev()
                    .find(|entry| matches!(entry, TranscriptEntry::PalConsultation { id, .. } if id == consultation_id))
                {
                    if let Some(delta) = text_delta {
                        text.push_str(delta);
                    }
                    if let Some(activity) = tool_activity {
                        if let Some(existing) = tools.iter_mut().find(|tool| tool.id == activity.id) {
                            *existing = activity.clone();
                        } else {
                            tools.push(activity.clone());
                        }
                    }
                }
            }
            EventPayload::PalConsultationCompleted {
                consultation_id,
                status: final_status,
                text: final_text,
                error: final_error,
                duration_ms: final_duration_ms,
                tools: final_tools,
                ..
            } => {
                if let Some(TranscriptEntry::PalConsultation { status, text, error, duration_ms, tools, .. }) = out
                    .iter_mut()
                    .rev()
                    .find(|entry| matches!(entry, TranscriptEntry::PalConsultation { id, .. } if id == consultation_id))
                {
                    *status = *final_status;
                    if !(final_text.is_empty() && *final_status == PalConsultationStatus::Stopped) {
                        *text = final_text.clone();
                    }
                    *error = final_error.clone();
                    *duration_ms = *final_duration_ms;
                    if !final_tools.is_empty() {
                        *tools = final_tools.clone();
                    }
                }
            }
            EventPayload::SessionImported { .. } => {
                out.push(TranscriptEntry::Notice { turn_id: last_turn_id_value.unwrap_or_default(), seq: ev.seq, at: ev.at, level: NoticeLevel::Info, text: "Session resumed. Earlier messages are shown above.".into(), data: None, problem: None });
            }
            EventPayload::ThreadForked { source_thread_id, source_turn_id, source_title, conversation, environment } => {
                out.push(TranscriptEntry::Forked {
                    turn_id: *source_turn_id,
                    seq: ev.seq,
                    source_thread_id: *source_thread_id,
                    source_turn_id: *source_turn_id,
                    source_title: source_title.clone(),
                    conversation: *conversation,
                    environment: *environment,
                    at: ev.at,
                });
            }
            EventPayload::TurnResumed => {
                let Some(turn_id) = turn_id else { continue };
                last_turn_id_value = Some(turn_id);
                unscoped_assistant_message_value = None;
                // The settled response keeps its summary: the report opens
                // its own segment after it, with elapsed time from here.
                turn_started_at.insert(turn_id, ev.at);
            }
            EventPayload::ImageReceived { id, origin, source, media } => {
                if let Some(turn_id) = turn_id.filter(|_| origin.is_root())
                    && !out.iter().any(|entry| matches!(entry, TranscriptEntry::Image { id: previous, turn_id: previous_turn, .. } if previous == id && *previous_turn == turn_id)) {
                        out.push(TranscriptEntry::Image { id: id.clone(), turn_id, seq: ev.seq, at: ev.at, origin: origin.clone(), source: source.clone(), media: media.clone() });
                }
            }
            EventPayload::AssistantTextDelta { message_id, origin, delta } => {
                if !origin.is_root() {
                    continue;
                }
                let Some((turn_id, message_id)) =
                    assistant_scope(turn_id, last_turn_id_value, *message_id, &mut unscoped_assistant_message_value, false)
                else {
                    continue;
                };
                // The completed event remains the canonical whole message. For
                // presentation, open a new stable segment whenever a row-making
                // event landed since the previous delta so tools and narration
                // keep exact event order without fragmenting the live DOM node.
                match tail_open_assistant(out, turn_id, message_id, origin) {
                    Some(TranscriptEntry::Assistant { text, .. }) => text.push_str(delta),
                    _ => {
                        let segment = next_segment(out, message_id, origin, lookup);
                        out.push(TranscriptEntry::Assistant {
                            id: message_id,
                            turn_id,
                            seq: ev.seq,
                            origin: origin.clone(),
                            segment,
                            text: delta.clone(),
                            thinking: None,
                            thinking_complete: false,
                            at: ev.at,
                            complete: false,
                        });
                    }
                }
            }
            EventPayload::AssistantThinkingDelta { message_id, origin, delta } => {
                if !origin.is_root() {
                    continue;
                }
                let Some((turn_id, message_id)) =
                    assistant_scope(turn_id, last_turn_id_value, *message_id, &mut unscoped_assistant_message_value, false)
                else {
                    continue;
                };
                match tail_open_assistant(out, turn_id, message_id, origin) {
                    Some(TranscriptEntry::Assistant { thinking, thinking_complete, .. }) => {
                        thinking.get_or_insert_with(String::new).push_str(delta);
                        *thinking_complete = false;
                    }
                    _ => {
                        let segment = next_segment(out, message_id, origin, lookup);
                        out.push(TranscriptEntry::Assistant {
                            id: message_id,
                            turn_id,
                            seq: ev.seq,
                            origin: origin.clone(),
                            segment,
                            text: String::new(),
                            thinking: Some(delta.clone()),
                            thinking_complete: false,
                            at: ev.at,
                            complete: false,
                        });
                    }
                }
            }
            EventPayload::AssistantThinkingCompleted { message_id, origin } => {
                // The daemon only closes reasoning inside a scoped turn.
                if !origin.is_root() || turn_id.is_none() {
                    continue;
                }
                // Reasoning streams into the open tail segment. Anything later
                // already opened a new segment, which ends the earlier one.
                if let Some(TranscriptEntry::Assistant { thinking: Some(_), thinking_complete, .. }) = tail_open_assistant(out, turn_id.unwrap_or_default(), *message_id, origin) {
                    *thinking_complete = true;
                }
            }
            EventPayload::AssistantMessageCompleted { message_id, origin, text, thinking } => {
                if !origin.is_root() {
                    continue;
                }
                let Some((turn_id, message_id)) =
                    assistant_scope(turn_id, last_turn_id_value, *message_id, &mut unscoped_assistant_message_value, true)
                else {
                    continue;
                };
                let mut segments = assistant_segment_indices(out, turn_id, message_id, origin, lookup);
                if segments.is_empty() {
                    out.push(TranscriptEntry::Assistant {
                        id: message_id,
                        turn_id,
                        seq: ev.seq,
                        origin: origin.clone(),
                        segment: next_segment(out, message_id, origin, lookup),
                        text: text.clone(),
                        thinking: thinking.clone(),
                        thinking_complete: false,
                        at: ev.at,
                        complete: true,
                    });
                } else {
                    let last_is_tail = segments.last().is_some_and(|index| only_hidden_after(out, *index));
                    let trailing_text = (!last_is_tail)
                        .then(|| assistant_field_suffix(out, &segments, text, AssistantField::Text))
                        .flatten()
                        .filter(|suffix| !suffix.is_empty());
                    let trailing_thinking = (!last_is_tail)
                        .then(|| assistant_field_suffix(out, &segments, thinking.as_deref()?, AssistantField::Thinking))
                        .flatten()
                        .filter(|suffix| !suffix.is_empty());
                    if trailing_text.is_some() || trailing_thinking.is_some() {
                        let segment = next_segment(out, message_id, origin, lookup);
                        out.push(TranscriptEntry::Assistant {
                            id: message_id,
                            turn_id,
                            seq: ev.seq,
                            origin: origin.clone(),
                            segment,
                            text: trailing_text.unwrap_or_default().to_string(),
                            thinking: trailing_thinking.map(str::to_string),
                            thinking_complete: false,
                            at: ev.at,
                            complete: true,
                        });
                        segments.push(out.len() - 1);
                    }
                    reconcile_assistant_field(out, &segments, text, AssistantField::Text);
                    if let Some(thinking) = thinking {
                        reconcile_assistant_field(out, &segments, thinking, AssistantField::Thinking);
                    }
                    for index in segments {
                        if let TranscriptEntry::Assistant { complete, .. } = &mut out[index] {
                            *complete = true;
                        }
                    }
                }
            }
            EventPayload::AssistantMessageBlocksRecovered { message_id, blocks, terminal_message_id, .. } => {
                let Some(turn_id) = turn_id else { continue };
                let recovered_ids = blocks.iter().map(|b| b.message_id).collect::<std::collections::HashSet<_>>();
                out.retain(|entry| !matches!(entry, TranscriptEntry::Assistant { id, turn_id: id_turn, origin, .. }
                    if *id_turn == turn_id && origin.is_root() && (*id == *message_id || recovered_ids.contains(id))));
                for block in blocks {
                    let index = out.iter().position(|entry| match entry {
                        TranscriptEntry::ToolCall { turn_id: id, call, origin, .. } => *id == turn_id && origin.is_root() && block.before_tool_call_id.as_ref() == Some(&call.id),
                        TranscriptEntry::TurnSummary { turn_id: id, .. } => *id == turn_id && block.before_tool_call_id.is_none(),
                        _ => false,
                    });
                    let Some(index) = index else { continue };
                    out.insert(index, TranscriptEntry::Assistant { id: block.message_id, turn_id, seq: block.seq, origin: EventOrigin::Root,
                        segment: 0, text: block.text.clone(), thinking: block.thinking.clone(), thinking_complete: true, at: block.at, complete: true });
                }
                for entry in out.iter_mut() {
                    if let TranscriptEntry::TurnSummary { turn_id: id, terminal_message_id: terminal, .. } = entry
                        && *id == turn_id { *terminal = Some(*terminal_message_id); }
                }
            }
            EventPayload::HtmlPublished { visual } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::Visual { turn_id, seq: ev.seq, at: ev.at, visual: visual.clone(), answer: None });
            }
            EventPayload::VisualAnswered { visual_id, status, answer, label, message_id, message } => {
                for entry in out.iter_mut().rev() {
                    if let TranscriptEntry::Visual { visual, answer: record, .. } = entry
                        && visual.id == *visual_id
                    {
                        *record = Some(VisualAnswerRecord { status: *status, answer: answer.clone(), label: label.clone(), at: ev.at });
                        break;
                    }
                }
                // A typed reply is the reader's own message in the turn.
                if let (Some(message_id), Some(message), Some(turn_id)) = (message_id, message, turn_id.or(last_turn_id_value))
                    && !lookup.users.contains(message_id)
                {
                    out.push(TranscriptEntry::User { id: *message_id, turn_id, seq: ev.seq, message: message.clone(), at: ev.at, interaction_mode: Default::default(), pal_mentions: Vec::new() });
                }
            }
            EventPayload::BrowserOpenRequested { request } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::BrowserOpen { turn_id, seq: ev.seq, at: ev.at, request: request.clone(), resolution: None });
            }
            EventPayload::BrowserOpenResolved { request_id, resolution } => {
                for entry in out.iter_mut().rev() {
                    if let TranscriptEntry::BrowserOpen { request, resolution: record, .. } = entry
                        && request.id == *request_id
                    {
                        record.get_or_insert_with(|| resolution.clone());
                        break;
                    }
                }
            }
            EventPayload::ToolCallStarted { call, origin } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::ToolCall {
                    turn_id,
                    seq: ev.seq,
                    origin: origin.clone(),
                    call: call.clone(),
                    output: None,
                    output_omitted: false,
                    stream_omitted: false,
                    is_error: false,
                    result_unknown: false,
                    complete: false,
                    at: ev.at,
                    mcp_app: None,
                });
            }
            EventPayload::McpAppAttached { tool_call_id, app } => {
                if let Some(TranscriptEntry::ToolCall { mcp_app, .. }) =
                    out.iter_mut().rev().find(|e| matches!(e, TranscriptEntry::ToolCall { call, .. } if &call.id == tool_call_id))
                {
                    *mcp_app = Some(app.clone());
                }
            }
            EventPayload::ToolCallCompleted { tool_call_id, output, output_omitted: omitted, is_error, result_unknown, .. } => {
                if let Some(TranscriptEntry::ToolCall { output: o, output_omitted, is_error: e, result_unknown: unknown, complete, .. }) =
                    out.iter_mut().rev().find(|e| matches!(e, TranscriptEntry::ToolCall { call, .. } if &call.id == tool_call_id))
                {
                    if lookup.omit_tool_outputs && (*omitted || should_omit_tool_output(output)) {
                        *o = None;
                        *output_omitted = true;
                    } else {
                        *o = Some(output.clone());
                        *output_omitted = false;
                    }
                    *e = *is_error;
                    // A later real result replaces an earlier unknown mark.
                    *unknown = *result_unknown;
                    *complete = true;
                }
            }
            EventPayload::TurnCompleted { stop_reason, usage, cost_usd, duration_ms, terminal_message_id, quiet: _ } => {
                let Some(turn_id) = turn_id else { continue };
                last_turn_id_value = Some(turn_id);
                mark_turn_complete(out, turn_id, lookup);
                // Each response segment settles once: a repeated settlement
                // with no work since the last one replaces its summary,
                // while work after a settlement (a late report's segment)
                // earns its own summary and fold.
                let summary = TranscriptEntry::TurnSummary {
                    turn_id,
                    seq: ev.seq,
                    stop_reason: *stop_reason,
                    usage: usage.clone(),
                    cost_usd: *cost_usd,
                    duration_ms: *duration_ms,
                    terminal_message_id: *terminal_message_id,
                    at: ev.at,
                    error: None,
                    problem: None,
                    partial: false,
                };
                settle_summary(out, turn_id, summary);
            }
            EventPayload::TurnFailed { error, problem, usage, cost_usd } => {
                let Some(turn_id) = turn_id else { continue };
                last_turn_id_value = Some(turn_id);
                mark_turn_complete(out, turn_id, lookup);
                let duration_ms = turn_started_at.get(&turn_id).map(|s| (ev.at - *s).num_milliseconds().max(0) as u64).unwrap_or(0);
                // The latest error is the one that shows: a repeated
                // failure with no work since replaces its segment summary.
                let summary = TranscriptEntry::TurnSummary {
                    turn_id,
                    seq: ev.seq,
                    stop_reason: StopReason::Error,
                    // What the attempt reported, when it reported any;
                    // a failure with nothing reported stays zero and
                    // unmarked, as before this field existed.
                    usage: usage.clone().unwrap_or_default(),
                    cost_usd: *cost_usd,
                    duration_ms,
                    terminal_message_id: None,
                    at: ev.at,
                    error: Some(error.clone()),
                    problem: problem.clone(),
                    partial: usage.is_some() || cost_usd.is_some(),
                };
                settle_summary(out, turn_id, summary);
            }
            EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
                let Some(turn_id) = turn_id else { continue };
                out.push(TranscriptEntry::Approval {
                    turn_id,
                    seq: ev.seq,
                    approval: approval.clone(),
                    decision: None,
                    auto: false,
                    answered_by: None,
                });
            }
            EventPayload::ApprovalAutoAllowed { approval } => {
                let Some(turn_id) = turn_id else { continue };
                out.push(TranscriptEntry::Approval {
                    turn_id,
                    seq: ev.seq,
                    approval: approval.clone(),
                    decision: Some(ApprovalDecision::AllowOnce),
                    auto: true,
                    answered_by: None,
                });
            }
            EventPayload::ApprovalResolved { approval_id, decision, answered_by } => {
                if let Some(TranscriptEntry::Approval { decision: d, answered_by: by, .. }) =
                    out.iter_mut().rev().find(|e| matches!(e, TranscriptEntry::Approval { approval, .. } if approval.id == *approval_id))
                {
                    *d = Some(decision.clone());
                    *by = answered_by.clone();
                }
            }
            EventPayload::RuntimeTaskStarted { task }
            | EventPayload::RuntimeTaskUpdated { task }
            | EventPayload::RuntimeTaskCompleted { task } => {
                if is_root_task(task, roots) { continue; }
                let turn_id = turn_id.unwrap_or(task.origin_turn_id);
                let mut incoming = task.clone();
                if incoming.started_seq == 0 {
                    incoming.started_seq = ev.seq;
                }
                incoming.updated_seq = ev.seq;
                if let Some(TranscriptEntry::RuntimeTask { task: current, .. }) =
                    out.iter_mut().find(|entry| matches!(entry, TranscriptEntry::RuntimeTask { task, .. } if task.id == incoming.id))
                {
                    incoming.started_seq = current.started_seq;
                    let restarted = matches!(&ev.payload, EventPayload::RuntimeTaskStarted { .. });
                    if current.status.is_active() || !incoming.status.is_active() || restarted {
                        *current = incoming;
                    }
                } else {
                    out.push(TranscriptEntry::RuntimeTask { turn_id, seq: incoming.started_seq, at: incoming.started_at, task: incoming });
                }
            }
            EventPayload::SessionTransitioned { from, to, text, handoff_summary, handoff_source, carried_facts, .. } => {
                // No text: an account switch whose accounts share the conversation; its "Switched to" line stands alone.
                if let Some(turn_id) = turn_id.or(last_turn_id_value).filter(|_| !text.is_empty()) {
                    // A harness switch's summary and carried facts ride on the
                    // row, expandable in clients (#218), same shape live events build.
                    let data = handoff_summary.as_ref().map(|summary| {
                        serde_json::json!({
                            "kind": "harness_switch",
                            "from": from,
                            "to": to,
                            "summary": summary,
                            "source": handoff_source,
                            "facts": carried_facts,
                        })
                    });
                    out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: NoticeLevel::Info, text: text.clone(), at: ev.at, data, problem: None });
                }
            }
            // `/clear` and a model/effort change happen between turns: each is a line after the last one.
            EventPayload::SessionCleared { .. } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::SessionCleared { turn_id, seq: ev.seq, at: ev.at });
            }
            EventPayload::TurnSettingsChanged { provider, model, effort, previous_model, previous_effort } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::SettingsChanged {
                    turn_id,
                    seq: ev.seq,
                    provider: provider.clone(),
                    model: model.clone(),
                    effort: effort.clone(),
                    previous_model: previous_model.clone(),
                    previous_effort: previous_effort.clone(),
                    at: ev.at,
                });
            }
            EventPayload::TurnContextChanged { permission_mode, previous_permission_mode, branch, previous_branch } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::ContextChanged {
                    turn_id,
                    seq: ev.seq,
                    permission_mode: *permission_mode,
                    previous_permission_mode: *previous_permission_mode,
                    branch: branch.clone(),
                    previous_branch: previous_branch.clone(),
                    at: ev.at,
                });
            }
            // A held send's agent finished updating: a line after the turn it followed.
            EventPayload::SendAgentUpdateWaitEnded { provider, outcome: AgentUpdateWaitOutcome::Succeeded, .. } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::AgentUpdated { turn_id, seq: ev.seq, provider: *provider, at: ev.at });
            }
            // Account switches and waits happen between turns: they belong to the last one.
            EventPayload::AccountSwitched { from, to, reason, text } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                let data = serde_json::json!({ "kind": "account_switched", "from": from, "to": to, "reason": reason });
                out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: NoticeLevel::Info, text: text.clone(), at: ev.at, data: Some(data), problem: None });
            }
            EventPayload::AccountWait { until, account, text } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                let data = serde_json::json!({ "kind": "account_wait", "until": until, "account": account });
                out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: NoticeLevel::Info, text: text.clone(), at: ev.at, data: Some(data), problem: None });
            }
            EventPayload::AccountWaitEnded { account, cancelled, text } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                let data = serde_json::json!({ "kind": "account_wait_ended", "account": account, "cancelled": cancelled });
                out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: NoticeLevel::Info, text: text.clone(), at: ev.at, data: Some(data), problem: None });
            }
            EventPayload::ProviderNotice { level, text, data, problem } => {
                // A recovered stream clears its reconnect warning: no leftover entry.
                if data.as_ref().and_then(|data| data.get("kind")).and_then(|kind| kind.as_str()) == Some("stream_reconnect_cleared") {
                    out.retain(|entry| {
                        !matches!(entry, TranscriptEntry::Notice { data: Some(data), .. }
                            if data.get("kind").and_then(|kind| kind.as_str()) == Some("stream_reconnect"))
                    });
                    continue;
                }
                // A fork or move notice is written to an idle source thread, between turns: it belongs to the last one.
                let fork = data
                    .as_ref()
                    .and_then(|data| data.get("kind"))
                    .and_then(|kind| kind.as_str())
                    .is_some_and(|kind| kind.starts_with("fork") || kind.starts_with("move"));
                let Some(turn_id) = turn_id.or(if fork { last_turn_id_value } else { None }) else { continue };
                // Retry and reconnect repeats merge into the entry before them
                // under their stable identity, showing the latest attempt and
                // reason; a changed reason (a different key) starts a new entry.
                let identity = retry_identity(data.as_ref());
                if let Some(identity) = identity
                    && let Some(TranscriptEntry::Notice { turn_id: last_turn, level: last_level, text: last_text, at: last_at, data: last_data, .. }) = out.last_mut()
                    && *last_turn == turn_id
                    && retry_identity(last_data.as_ref()) == Some(identity)
                {
                    *last_level = *level;
                    *last_text = text.clone();
                    *last_at = ev.at;
                    *last_data = data.clone();
                    continue;
                }
                out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: *level, text: text.clone(), at: ev.at, data: data.clone(), problem: problem.clone() });
            }
            EventPayload::IdleCompactionStarted { context_tokens, cache_expires_at, cache_ttl_seconds } => {
                let Some(turn_id) = turn_id else { continue };
                out.push(TranscriptEntry::Notice {
                    turn_id,
                    seq: ev.seq,
                    level: NoticeLevel::Info,
                    text: "Compacted while you were away".into(),
                    at: ev.at,
                    data: Some(serde_json::json!({
                        "kind": "idle_compaction",
                        "context_tokens": context_tokens,
                        "cache_expires_at": cache_expires_at,
                        "cache_ttl_seconds": cache_ttl_seconds,
                    })),
                    problem: None,
                });
            }
            EventPayload::BackgroundCompactionSwitched { context_tokens_before, context_tokens_after, tail_turns, cost_usd, .. } => {
                let Some(turn_id) = turn_id else { continue };
                out.push(TranscriptEntry::Notice {
                    turn_id,
                    seq: ev.seq,
                    level: NoticeLevel::Info,
                    text: background_compaction_text(*context_tokens_before, *context_tokens_after),
                    at: ev.at,
                    data: Some(serde_json::json!({
                        "kind": "background_compaction",
                        "context_tokens": context_tokens_before,
                        "context_after": context_tokens_after,
                        "tail_turns": tail_turns,
                        "cost_usd": cost_usd,
                    })),
                    problem: None,
                });
            }
            EventPayload::BackgroundCompactionDiscarded { reason, context_tokens_before, cost_usd } => {
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::Notice {
                    turn_id,
                    seq: ev.seq,
                    level: NoticeLevel::Info,
                    text: background_compaction_discarded_text(*reason),
                    at: ev.at,
                    data: Some(serde_json::json!({
                        "kind": "background_compaction_discarded",
                        "reason": reason,
                        "context_tokens": context_tokens_before,
                        "cost_usd": cost_usd,
                    })),
                    problem: None,
                });
            }
            EventPayload::WorkspaceReverted { to_turn_id, commit, files_restored, conversation, removed_turn_ids } => {
                let Some(turn_id) = turn_id else { continue };
                let removed_turn_ids = lookup.rewind.record(*to_turn_id, removed_turn_ids);
                out.push(TranscriptEntry::Reverted {
                    turn_id,
                    seq: ev.seq,
                    commit: commit.clone(),
                    files_restored: *files_restored,
                    conversation: *conversation,
                    removed_turn_ids,
                    at: ev.at,
                });
            }
            EventPayload::OutsideRepoChanged { repos } => {
                // Recorded after the turn ends; show it under that turn.
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::OutsideRepoChanged { turn_id, seq: ev.seq, repos: repos.clone(), at: ev.at });
            }
            EventPayload::OutsideEditsDetected { edits } => {
                // Recorded after the turn ends; show it under that turn.
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::OutsideEditsDetected { turn_id, seq: ev.seq, edits: edits.clone(), at: ev.at });
            }
            EventPayload::PullRequestLinked { link } => {
                // Recorded when the turn ends; the card goes under that turn.
                let Some(turn_id) = turn_id.or(last_turn_id_value) else { continue };
                out.push(TranscriptEntry::PullRequestLinked { turn_id, seq: ev.seq, link: link.clone(), at: ev.at });
            }
            EventPayload::ProviderSessionReleased { reason } => {
                // Releases happen between turns; show them under the last one.
                let (Some(turn_id), Some(text)) = (turn_id.or(last_turn_id_value), reason.notice_text()) else { continue };
                out.push(TranscriptEntry::Notice { turn_id, seq: ev.seq, level: NoticeLevel::Info, text: text.into(), at: ev.at, data: None, problem: None });
            }
            EventPayload::ContextRotationStarted { rotation_id, reason, used_tokens, window_tokens } => {
                out.push(TranscriptEntry::Rotation {
                    turn_id: last_turn_id_value.unwrap_or_default(),
                    seq: ev.seq,
                    rotation_id: rotation_id.clone(),
                    reason: *reason,
                    pending: true,
                    used_tokens: *used_tokens,
                    window_tokens: *window_tokens,
                    handoff: None,
                    handoff_status: None,
                    edited: false,
                    carried: None,
                    from: None,
                    to: None,
                    at: ev.at,
                });
            }
            EventPayload::ContextRotated {
                rotation_id: id, reason: why, handoff: text, handoff_status: status, carried: facts, from: old, to: new, ..
            } => {
                // The row keeps the place and time its start gave it.
                let row = out.iter_mut().rev().find(|entry| matches!(entry, TranscriptEntry::Rotation { rotation_id, .. } if rotation_id == id));
                if let Some(TranscriptEntry::Rotation { reason, pending, handoff, handoff_status, carried, from, to, .. }) = row {
                    *reason = *why;
                    *pending = false;
                    *handoff = text.clone();
                    *handoff_status = Some(status.clone());
                    *carried = Some(facts.clone());
                    *from = Some(old.clone());
                    *to = Some(new.clone());
                } else {
                    out.push(TranscriptEntry::Rotation {
                        turn_id: last_turn_id_value.unwrap_or_default(),
                        seq: ev.seq,
                        rotation_id: id.clone(),
                        reason: *why,
                        pending: false,
                        used_tokens: 0,
                        window_tokens: None,
                        handoff: text.clone(),
                        handoff_status: Some(status.clone()),
                        edited: false,
                        carried: Some(facts.clone()),
                        from: Some(old.clone()),
                        to: Some(new.clone()),
                        at: ev.at,
                    });
                }
            }
            EventPayload::HandoffEdited { rotation_id: id, text } => {
                let row = out.iter_mut().rev().find(|entry| matches!(entry, TranscriptEntry::Rotation { rotation_id, .. } if rotation_id == id));
                if let Some(TranscriptEntry::Rotation { handoff, edited, .. }) = row {
                    *handoff = Some(text.clone());
                    *edited = true;
                }
            }
            EventPayload::HistoryImported { from_machine, from_machine_name, from_thread, from_title, items, omitted } => {
                out.push(TranscriptEntry::History {
                    turn_id: TurnId::nil(),
                    seq: ev.seq,
                    from_machine: from_machine.clone(),
                    from_machine_name: from_machine_name.clone(),
                    from_thread: *from_thread,
                    from_title: from_title.clone(),
                    items: items.clone(),
                    omitted: *omitted,
                    at: ev.at,
                });
            }
            EventPayload::ProviderSessionBound { session_id, .. } => {
                roots.insert((ev.thread_id, session_id.clone()));
                out.retain(|entry| match entry {
                    TranscriptEntry::RuntimeTask { task, .. } => !is_root_task(task, roots),
                    _ => true,
                });
            }
            EventPayload::AsyncQuestionsRequested { .. } | EventPayload::ProviderCommandsUpdated { .. } | EventPayload::ProviderUsageUpdated { .. }
            | EventPayload::ThreadCreated { .. }
            | EventPayload::ThreadUpdated { .. }
            | EventPayload::MessageQueued { .. }
            | EventPayload::MessageQueueUpdated { .. }
            | EventPayload::MessageQueueMoved { .. }
            | EventPayload::MessageQueueMerged { .. }
            | EventPayload::MessagePinUpdated { .. }
            | EventPayload::ThreadNotesUpdated { .. }
            // The goal is thread state the header shows, never a transcript row.
            | EventPayload::ThreadGoalUpdated { .. }
            | EventPayload::ThreadMessageHeld { .. }
            | EventPayload::ThreadMessageResolved { .. }
            | EventPayload::ThreadMessageUpdated { .. }
            | EventPayload::SubagentMessageUpdated { .. }
            | EventPayload::MessageRemoved { .. }
            | EventPayload::WorktreeCleaned { .. }
            | EventPayload::WorktreeRestored { .. }
            | EventPayload::ThreadArchived
            | EventPayload::ToolCallOutputDelta { .. } // `TranscriptFold::apply` keeps their identity, not their text
            | EventPayload::CheckpointUpdated { .. }
            // A send's wait for its agent's update is pending-bubble state: history shows only a finished update
            // (`AgentUpdated`, above), never the wait itself or a failed one.
            | EventPayload::SendWaitingForAgentUpdate { .. }
            | EventPayload::SendAgentUpdateWaitEnded { .. }
            // A mode flip is composer state, not a transcript row.
            | EventPayload::InteractionModeChanged { .. } => {}
        }
    }
    *last_turn_id = last_turn_id_value;
    *unscoped_assistant_message = unscoped_assistant_message_value;
}

/// Recover legacy Claude continuations that arrived after a provisional result
/// had cleared the daemon's active turn. Those events also received a fresh
/// message id per chunk, so retain the first id until the canonical completion
/// frame closes the continuation.
fn assistant_scope(
    explicit_turn_id: Option<TurnId>,
    last_turn_id: Option<TurnId>,
    provider_message_id: MessageId,
    unscoped_message: &mut Option<(TurnId, MessageId)>,
    complete: bool,
) -> Option<(TurnId, MessageId)> {
    let turn_id = explicit_turn_id.or(last_turn_id)?;
    if explicit_turn_id.is_some() {
        *unscoped_message = None;
        return Some((turn_id, provider_message_id));
    }

    let message_id = unscoped_message
        .filter(|(candidate_turn, _)| *candidate_turn == turn_id)
        .map(|(_, message_id)| message_id)
        .unwrap_or(provider_message_id);
    *unscoped_message = (!complete).then_some((turn_id, message_id));
    Some((turn_id, message_id))
}

/// Whether the row at `index` is drawn nowhere between two pieces of the same
/// message: clients nest it under the tool or task that owns it, or show it
/// above or beside the turn. Text that continues across such a row stays one
/// segment, so a word is never cut in two Markdown documents. This mirrors
/// `drawsBetweenText` in `packages/koko-client/src/transcript.ts`.
fn hidden_between_text(out: &[TranscriptEntry], index: usize) -> bool {
    let before = &out[..index];
    match &out[index] {
        // A subagent's own tool call is drawn under its task, wherever it ran.
        TranscriptEntry::ToolCall { origin, call, .. } => {
            !origin.is_root()
                || call.parent_id.as_ref().is_some_and(|parent| {
                    *parent != call.id
                        && before.iter().any(|entry| matches!(entry, TranscriptEntry::ToolCall { call: other, .. } if other.id == *parent))
                })
        }
        // A task is drawn under the tool that launched it, or under its parent task.
        TranscriptEntry::RuntimeTask { task, .. } => {
            task.tool_call_id
                .as_ref()
                .is_some_and(|id| before.iter().any(|entry| matches!(entry, TranscriptEntry::ToolCall { call, .. } if call.id == *id)))
                || task.parent_id.as_ref().is_some_and(|parent| {
                    *parent != task.id
                        && before
                            .iter()
                            .any(|entry| matches!(entry, TranscriptEntry::RuntimeTask { task: other, .. } if other.id == *parent))
                })
        }
        // Published pages sit above the turn; outside-repo notes, pull request cards, and Pal consultations sit alongside it.
        TranscriptEntry::Visual { .. }
        | TranscriptEntry::OutsideRepoChanged { .. }
        | TranscriptEntry::OutsideEditsDetected { .. }
        | TranscriptEntry::PullRequestLinked { .. }
        | TranscriptEntry::PalConsultation { .. } => true,
        _ => false,
    }
}

/// Whether every row after `index` is hidden between text.
fn only_hidden_after(out: &[TranscriptEntry], index: usize) -> bool {
    (index + 1..out.len()).all(|later| hidden_between_text(out, later))
}

/// The open segment of this message that new text continues: the last row that
/// is drawn, ignoring rows that are hidden between text. A tool, notice,
/// approval or other assistant message drawn after it closes it without
/// changing its key.
/// The open tail segment of one message in one turn. A message id reused
/// by a later turn (a replacement reply after a rewind) is a different
/// message: it never continues or reconciles the earlier turn's segments.
fn tail_open_assistant<'a>(
    out: &'a mut [TranscriptEntry],
    turn_id: TurnId,
    id: MessageId,
    origin: &EventOrigin,
) -> Option<&'a mut TranscriptEntry> {
    let index = (0..out.len()).rev().find(|&index| !hidden_between_text(out, index))?;
    let is_match = matches!(
        &out[index],
        TranscriptEntry::Assistant {
            id: candidate,
            turn_id: candidate_turn,
            origin: candidate_origin,
            complete: false,
            ..
        } if *candidate == id && *candidate_turn == turn_id && candidate_origin == origin
    );
    if is_match { Some(&mut out[index]) } else { None }
}

fn next_segment(out: &[TranscriptEntry], id: MessageId, origin: &EventOrigin, lookup: &TranscriptLookup) -> u32 {
    lookup
        .assistants
        .get(&id)
        .into_iter()
        .flatten()
        .map(|&index| &out[index])
        .filter_map(|entry| match entry {
            TranscriptEntry::Assistant { id: candidate, origin: candidate_origin, segment, .. }
                if *candidate == id && candidate_origin == origin =>
            {
                Some(*segment)
            }
            _ => None,
        })
        .max()
        .map_or(0, |segment| segment + 1)
}

fn assistant_segment_indices(
    out: &[TranscriptEntry],
    turn_id: TurnId,
    id: MessageId,
    origin: &EventOrigin,
    lookup: &TranscriptLookup,
) -> Vec<usize> {
    lookup
        .assistants
        .get(&id)
        .into_iter()
        .flatten()
        .copied()
        .filter(|&index| {
            matches!(&out[index], TranscriptEntry::Assistant { turn_id: candidate_turn, origin: candidate, .. }
                if *candidate_turn == turn_id && candidate == origin)
        })
        .collect()
}

#[derive(Clone, Copy)]
enum AssistantField {
    Text,
    Thinking,
}

fn assistant_field(entry: &TranscriptEntry, field: AssistantField) -> &str {
    match (entry, field) {
        (TranscriptEntry::Assistant { text, .. }, AssistantField::Text) => text,
        (TranscriptEntry::Assistant { thinking, .. }, AssistantField::Thinking) => thinking.as_deref().unwrap_or_default(),
        _ => "",
    }
}

/// Like canonical.strip_prefix(concatenated_segments), without constructing that
/// concatenation. The returned slice borrows only canonical, never the transcript.
fn assistant_field_suffix<'a>(out: &[TranscriptEntry], indices: &[usize], canonical: &'a str, field: AssistantField) -> Option<&'a str> {
    let mut remaining = canonical;
    for &index in indices {
        remaining = remaining.strip_prefix(assistant_field(&out[index], field))?;
    }
    Some(remaining)
}

/// Reconcile streamed slices with the provider's authoritative completed message.
/// Compare borrowed text; allocate only the replacement segment. Unchanged prefix
/// strings stay in place and obsolete tails are dropped, not kept as empty buffers.
fn reconcile_assistant_field(out: &mut [TranscriptEntry], indices: &[usize], canonical: &str, field: AssistantField) {
    if indices.is_empty() || assistant_field_suffix(out, indices, canonical, field) == Some("") {
        return;
    }
    let streamed_len = indices.iter().map(|&index| assistant_field(&out[index], field).len()).sum::<usize>();
    let common_prefix = indices
        .iter()
        .flat_map(|&index| assistant_field(&out[index], field).chars())
        .zip(canonical.chars())
        .take_while(|(left, right)| left == right)
        .map(|(ch, _)| ch.len_utf8())
        .sum::<usize>();
    let target_position = if streamed_len == 0 {
        if matches!(field, AssistantField::Thinking) { 0 } else { indices.len() - 1 }
    } else {
        let mut consumed = 0;
        indices
            .iter()
            .position(|&index| {
                let len = assistant_field(&out[index], field).len();
                let contains = common_prefix < consumed + len;
                consumed += len;
                contains
            })
            .unwrap_or(indices.len() - 1)
    };
    let consumed_before = indices.iter().take(target_position).map(|&index| assistant_field(&out[index], field).len()).sum::<usize>();
    let piece = assistant_field(&out[indices[target_position]], field);
    let keep = common_prefix.saturating_sub(consumed_before).min(piece.len());
    let suffix = &canonical[common_prefix..];
    let mut replacement = String::with_capacity(keep + suffix.len());
    replacement.push_str(&piece[..keep]);
    replacement.push_str(suffix);
    let mut replacement = Some(replacement);

    for (position, &index) in indices.iter().enumerate() {
        if let TranscriptEntry::Assistant { text, thinking, .. } = &mut out[index] {
            if position < target_position {
                // The old reconciliation normalized empty thinking to None.
                if matches!(field, AssistantField::Thinking) && thinking.as_ref().is_some_and(String::is_empty) {
                    *thinking = None;
                }
                continue;
            }
            let value = if position == target_position { replacement.take().unwrap_or_default() } else { String::new() };
            match field {
                AssistantField::Text => *text = value,
                AssistantField::Thinking => *thinking = (!value.is_empty()).then_some(value),
            }
        }
    }
}

/// Append a segment's summary, replacing the previous one only when no
/// response work landed after it (a repeated settlement of the same segment).
fn settle_summary(out: &mut Vec<TranscriptEntry>, turn_id: TurnId, summary: TranscriptEntry) {
    let last_summary = out.iter().rposition(|row| matches!(row, TranscriptEntry::TurnSummary { turn_id: id, .. } if *id == turn_id));
    if let Some(index) = last_summary {
        let work_since = out[index + 1..].iter().any(|row| {
            matches!(
                row,
                TranscriptEntry::Assistant { turn_id: id, .. }
                    | TranscriptEntry::ToolCall { turn_id: id, .. }
                    | TranscriptEntry::Approval { turn_id: id, .. }
                    | TranscriptEntry::Image { turn_id: id, .. }
                    | TranscriptEntry::Visual { turn_id: id, .. }
                    | TranscriptEntry::BrowserOpen { turn_id: id, .. }
                    | TranscriptEntry::RuntimeTask { turn_id: id, .. }
                    | TranscriptEntry::PalConsultation { turn_id: id, .. }
                    | TranscriptEntry::User { turn_id: id, .. }
                    if *id == turn_id
            )
        });
        if !work_since {
            out[index] = summary;
            return;
        }
    }
    out.push(summary);
}

fn mark_turn_complete(out: &mut [TranscriptEntry], turn: TurnId, lookup: &TranscriptLookup) {
    for &index in lookup.turns.get(&turn).into_iter().flatten() {
        let e = &mut out[index];
        match e {
            TranscriptEntry::Assistant { turn_id, complete, .. } if *turn_id == turn => *complete = true,
            TranscriptEntry::ToolCall { turn_id, complete, output, .. } if *turn_id == turn && !*complete => {
                *complete = true;
                if output.is_none() {
                    *output = Some(Value::Null);
                }
            }
            _ => {}
        }
    }
}

/// Fold sparse updates without erasing independently reported account limits.
pub fn project_provider_usage(events: &[ThreadEvent]) -> ProviderUsage {
    let mut result = ProviderUsage::default();
    for event in events {
        if matches!(event.payload, EventPayload::SessionTransitioned { .. }) {
            result = ProviderUsage::default();
        }
        // A fresh session starts with an empty context; plan limits are the account's.
        // A failed refresh kept the old session, and its context.
        if matches!(event.payload, EventPayload::ContextRotated { session_kept: false, .. } | EventPayload::SessionCleared { .. }) {
            result.context = None;
            result.prompt_cache = None;
        }
        if let EventPayload::ProviderUsageUpdated { usage } = &event.payload {
            if usage.context.is_some() {
                result.context = usage.context.clone();
            }
            if usage.prompt_cache.is_some() {
                result.prompt_cache = usage.prompt_cache.clone();
            }
            if let Some(limits) = &usage.limits {
                let current = result.limits.get_or_insert_default();
                // One row per window: a provider can name the same 5-hour
                // window differently in a live read and an in-turn report.
                let same = |old: &UsageLimit, new: &UsageLimit| match (old.window_minutes, new.window_minutes) {
                    (Some(a), Some(b)) => a == b,
                    _ => old.name == new.name,
                };
                for limit in limits {
                    if let Some(old) = current.iter_mut().find(|old| same(old, limit)) {
                        old.name = limit.name.clone();
                        old.used_percent = limit.used_percent;
                        old.window_minutes = limit.window_minutes.or(old.window_minutes);
                        old.take_reset_from(limit, event.at.timestamp());
                    } else {
                        current.push(limit.clone());
                    }
                }
            }
        }
    }
    result
}

/// Async questions survive turn completion, session release, and client
/// reload. One recorded after a rewind for a removed turn was still in
/// flight when the rewind committed: it stays out, so a question from a
/// turn the person undid never returns as a card they can answer. A
/// question recorded before the rewind stays, like the rewound history.
pub fn project_pending_questions(events: &[ThreadEvent]) -> Vec<AsyncQuestionRequest> {
    let mut requests = Vec::<AsyncQuestionRequest>::new();
    let mut answered = std::collections::HashSet::new();
    let mut rewind = RewindState::default();
    let mut last_turn_id = None;
    for event in events {
        match &event.payload {
            EventPayload::TurnStarted { .. } => {
                if let Some(turn_id) = event.turn_id {
                    if !rewind.order.contains(&turn_id) {
                        rewind.order.push(turn_id);
                    }
                    last_turn_id = Some(turn_id);
                }
            }
            EventPayload::WorkspaceReverted { to_turn_id, removed_turn_ids, .. } => {
                let _ = rewind.record(*to_turn_id, removed_turn_ids);
            }
            EventPayload::AsyncQuestionsRequested { request } => {
                if !rewind.is_removed(event.turn_id, last_turn_id)
                    && !answered.contains(&request.id)
                    && !requests.iter().any(|r| r.id == request.id)
                {
                    requests.push(request.clone());
                }
            }
            EventPayload::PalConsultationCompleted {
                consultation_id,
                status: PalConsultationStatus::Stopped | PalConsultationStatus::Failed,
                ..
            } => {
                let prefix = format!("pal:{consultation_id}:");
                requests.retain(|r| !r.id.starts_with(&prefix));
            }
            EventPayload::AsyncQuestionsAnswered { request_id, .. } => {
                answered.insert(request_id.clone());
                requests.retain(|r| r.id != *request_id);
            }
            _ => {}
        }
    }
    requests
}

#[cfg(test)]
mod tests {
    use super::{project_runtime_tasks, project_thread_activity, project_transcript};
    use chrono::{Duration, TimeZone, Utc};
    use koko_protocol::*;
    use uuid::Uuid;

    #[test]
    fn omp_recovery_live_settled_reload_preserves_exact_blocks_and_tools() {
        let events: Vec<ThreadEvent> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/omp-recovered-boundaries.json")).unwrap();
        let mut fold = super::TranscriptFold::default();
        for event in &events[..events.len() - 1] {
            fold.apply(event);
        }
        let before = project_transcript(&events[..events.len() - 1]);
        let original = events
            .iter()
            .find_map(|event| match &event.payload {
                EventPayload::AssistantMessageCompleted { text, .. } => Some(text),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            before
                .iter()
                .filter_map(|entry| match entry {
                    TranscriptEntry::Assistant { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<String>(),
            *original
        );
        let correction = events.last().unwrap();
        fold.apply(correction);
        let settled = fold.finish();
        let reloaded: Vec<ThreadEvent> = serde_json::from_str(&serde_json::to_string(&events).unwrap()).unwrap();
        assert_eq!(serde_json::to_value(&settled).unwrap(), serde_json::to_value(project_transcript(&reloaded)).unwrap());
        let EventPayload::AssistantMessageBlocksRecovered { blocks, terminal_message_id, .. } = &correction.payload else { unreachable!() };
        let terminal = settled
            .iter()
            .find_map(|entry| match entry {
                TranscriptEntry::Assistant { id, text, .. } if id == terminal_message_id => Some(text),
                _ => None,
            })
            .unwrap();
        assert_eq!(terminal, &blocks.last().unwrap().text);
        assert!(
            settled.iter().any(
                |entry| matches!(entry, TranscriptEntry::TurnSummary { terminal_message_id: Some(id), .. } if id == terminal_message_id)
            )
        );
        let tools = |entries: &[TranscriptEntry]| {
            serde_json::to_value(entries.iter().filter(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })).collect::<Vec<_>>())
                .unwrap()
        };
        assert_eq!(tools(&before), tools(&settled));
        let kinds = settled
            .iter()
            .map(|entry| match entry {
                TranscriptEntry::User { .. } => "user",
                TranscriptEntry::Assistant { .. } => "assistant",
                TranscriptEntry::ToolCall { .. } => "tool",
                _ => "end",
            })
            .collect::<Vec<_>>();
        assert_eq!(kinds, ["user", "assistant", "assistant", "tool", "tool", "assistant", "assistant", "end"]);
        let (page, cursor) = crate::transcript_page_ref(&settled, Some(2), None);
        assert_eq!(page.len(), 3, "same-sequence native tail blocks stay together");
        assert!(cursor.is_some());
        let mut duplicate = events.clone();
        duplicate.push(correction.clone());
        assert_eq!(serde_json::to_value(project_transcript(&duplicate)).unwrap(), serde_json::to_value(&settled).unwrap());
    }

    fn runtime_task(id: &str, kind: RuntimeTaskKind, status: RuntimeTaskStatus, offset_seconds: i64) -> RuntimeTask {
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap() + Duration::seconds(offset_seconds);
        RuntimeTask {
            id: id.into(),
            thread_id: Uuid::from_u128(1),
            origin_turn_id: Uuid::from_u128(2),
            started_seq: 0,
            updated_seq: 0,
            kind,
            status,
            title: id.into(),
            detail: None,
            provider_type: None,
            parent_id: None,
            tool_call_id: None,
            provider_thread_id: None,
            model: None,
            effort: None,
            backgrounded: kind != RuntimeTaskKind::Agent,
            last_tool_name: None,
            usage: None,
            stats: RuntimeTaskStats::default(),
            capabilities: RuntimeTaskCapabilities::default(),
            started_at: at,
            updated_at: at,
            completed_at: (!status.is_active()).then_some(at),
        }
    }

    fn event(seq: EventSeq, task: RuntimeTask, payload: fn(RuntimeTask) -> EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: task.thread_id, turn_id: Some(task.origin_turn_id), at: task.updated_at, payload: payload(task) }
    }

    #[test]
    fn historical_root_as_child_is_hidden_even_when_binding_arrived_later() {
        let mut phantom = runtime_task("root", RuntimeTaskKind::Agent, RuntimeTaskStatus::Waiting, 0);
        phantom.provider_thread_id = Some("root-session".into());
        let mut child = runtime_task("child", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 1);
        child.provider_thread_id = Some("child-session".into());
        let mut process = runtime_task("process", RuntimeTaskKind::Process, RuntimeTaskStatus::Running, 2);
        process.provider_thread_id = Some("root-session".into());
        let events = vec![
            event(1, phantom.clone(), |task| EventPayload::RuntimeTaskStarted { task }),
            ThreadEvent {
                seq: 2,
                thread_id: phantom.thread_id,
                turn_id: Some(phantom.origin_turn_id),
                at: phantom.updated_at,
                payload: EventPayload::ProviderSessionBound { session_id: "root-session".into(), model: None },
            },
            event(3, child, |task| EventPayload::RuntimeTaskStarted { task }),
            event(4, process, |task| EventPayload::RuntimeTaskStarted { task }),
            event(5, phantom, |task| EventPayload::RuntimeTaskUpdated { task }),
        ];
        let reloaded: Vec<ThreadEvent> = serde_json::from_str(&serde_json::to_string(&events).unwrap()).unwrap();
        let tasks = project_runtime_tasks(&reloaded);
        assert_eq!(tasks.iter().map(|task| task.id.as_str()).collect::<Vec<_>>(), ["child", "process"]);
        let rows = project_transcript(&reloaded);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| matches!(row, TranscriptEntry::RuntimeTask { task, .. } if task.id != "root")));
        // Without a root binding, unknown agents must be retained.
        let unbound: Vec<_> =
            reloaded.into_iter().filter(|event| !matches!(event.payload, EventPayload::ProviderSessionBound { .. })).collect();
        assert_eq!(project_runtime_tasks(&unbound).len(), 3);
    }

    #[test]
    fn closed_reasoning_survives_reload_until_more_reasoning_arrives() {
        let thread_id = Uuid::new_v4();
        let turn_id = Uuid::new_v4();
        let message_id = Uuid::new_v4();
        let thinking = |delta: &str| EventPayload::AssistantThinkingDelta { message_id, origin: EventOrigin::Root, delta: delta.into() };
        let closed = EventPayload::AssistantThinkingCompleted { message_id, origin: EventOrigin::Root };
        let project = |payloads: Vec<EventPayload>| {
            let events: Vec<_> = payloads
                .into_iter()
                .enumerate()
                .map(|(seq, payload)| ThreadEvent { seq: seq as EventSeq + 1, thread_id, turn_id: Some(turn_id), at: Utc::now(), payload })
                .collect();
            let reloaded: Vec<ThreadEvent> = serde_json::from_str(&serde_json::to_string(&events).unwrap()).unwrap();
            let rows = project_transcript(&reloaded);
            let [TranscriptEntry::Assistant { thinking_complete, complete: false, .. }] = rows.as_slice() else { panic!("{rows:?}") };
            *thinking_complete
        };
        assert!(!project(vec![thinking("Plan.")]));
        assert!(project(vec![thinking("Plan."), closed.clone()]));
        assert!(!project(vec![thinking("Plan."), closed, thinking(" More.")]));
    }

    #[test]
    fn outside_repo_change_after_a_turn_shows_under_that_turn() {
        let thread_id = Uuid::new_v4();
        let turn_id = Uuid::new_v4();
        let change = OutsideRepoChange {
            repo: "infra".into(),
            name: "infra".into(),
            source_path: "/work/acme/infra".into(),
            dirty_files: 1,
            head_moved: true,
        };
        let message = UserMessage::text("Add SSO");
        let events = [
            (Some(turn_id), EventPayload::TurnStarted { message_id: Uuid::new_v4(), message, interaction_mode: Default::default() }),
            (None, EventPayload::OutsideRepoChanged { repos: vec![change.clone()] }),
        ];
        let events: Vec<_> = events
            .into_iter()
            .enumerate()
            .map(|(seq, (turn, payload))| ThreadEvent { seq: seq as EventSeq + 1, thread_id, turn_id: turn, at: Utc::now(), payload })
            .collect();
        let rows = project_transcript(&events);
        let Some(TranscriptEntry::OutsideRepoChanged { turn_id: row_turn, seq: 2, repos, .. }) = rows.last() else { panic!("{rows:?}") };
        assert_eq!(*row_turn, turn_id);
        assert_eq!(repos, &vec![change]);
    }

    #[test]
    fn a_plan_turn_keeps_its_mode_in_the_projected_history() {
        let events = [ThreadEvent {
            seq: 1,
            thread_id: Uuid::new_v4(),
            turn_id: Some(Uuid::new_v4()),
            at: Utc::now(),
            payload: EventPayload::TurnStarted {
                message_id: Uuid::new_v4(),
                message: UserMessage::text("plan it"),
                interaction_mode: InteractionMode::Plan,
            },
        }];
        let rows = project_transcript(&events);
        let Some(TranscriptEntry::User { interaction_mode, .. }) = rows.first() else { panic!("{rows:?}") };
        assert_eq!(*interaction_mode, InteractionMode::Plan);
        // The mode is on the wire for a non-default turn, like the event.
        let value = serde_json::to_value(&rows[0]).unwrap();
        assert_eq!(value["interaction_mode"], "plan");
    }

    #[test]
    fn a_retried_message_supersedes_its_old_copy_and_intervening_errors() {
        let thread_id = Uuid::new_v4();
        let (first, retry, later) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let message_id = Uuid::new_v4();
        let started =
            |id| EventPayload::TurnStarted { message_id: id, message: UserMessage::text("look"), interaction_mode: Default::default() };
        let failed = |error: &str| EventPayload::TurnFailed { error: error.into(), problem: None, usage: None, cost_usd: None };
        let project = |events: &[(Uuid, EventPayload)]| {
            let events: Vec<_> = events
                .iter()
                .enumerate()
                .map(|(seq, (turn, payload))| ThreadEvent {
                    seq: seq as EventSeq + 1,
                    thread_id,
                    turn_id: Some(*turn),
                    at: Utc::now(),
                    payload: payload.clone(),
                })
                .collect();
            project_transcript(&events)
                .iter()
                .map(|row| match row {
                    TranscriptEntry::User { turn_id, .. } => format!("user:{turn_id}"),
                    TranscriptEntry::TurnSummary { error, .. } => format!("error:{}", error.as_deref().unwrap_or("")),
                    other => format!("{other:?}"),
                })
                .collect::<Vec<_>>()
        };
        // Written, refused as too large, written again on the retry, and the
        // retry fails too: one question, the latest error.
        assert_eq!(
            project(&[
                (first, started(message_id)),
                (first, failed("too large")),
                (retry, started(message_id)),
                (retry, failed("compaction failed"))
            ]),
            [format!("user:{retry}"), "error:compaction failed".to_string()]
        );
        // A repeated failure of one turn keeps only its latest error.
        assert_eq!(
            project(&[(first, started(message_id)), (first, failed("one")), (first, failed("two"))]),
            [format!("user:{first}"), "error:two".to_string()]
        );
        // A split batch reaching back behind a newer question touches
        // nothing: the older copy and its error stay.
        assert_eq!(
            project(&[
                (first, started(message_id)),
                (first, failed("too large")),
                (later, started(Uuid::new_v4())),
                (retry, started(message_id)),
            ]),
            [format!("user:{first}"), "error:too large".to_string(), format!("user:{later}")]
        );
    }

    #[test]
    fn a_pull_request_link_written_late_stays_with_its_own_turn() {
        let thread_id = Uuid::new_v4();
        let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
        let link = |number: u64| PullRequestLink {
            owner: "acme".into(),
            repo: "app".into(),
            number,
            url: format!("https://github.com/acme/app/pull/{number}"),
            reason: PullRequestLinkReason::Created,
        };
        let started = |text: &str| EventPayload::TurnStarted {
            message_id: Uuid::new_v4(),
            message: UserMessage::text(text),
            interaction_mode: Default::default(),
        };
        // The first turn's detection finished after the next turn began; a link without a turn joins the latest.
        let events = [
            (Some(first), started("Open a PR")),
            (Some(second), started("Thanks")),
            (Some(first), EventPayload::PullRequestLinked { link: link(7) }),
            (None, EventPayload::PullRequestLinked { link: link(8) }),
        ];
        let events: Vec<_> = events
            .into_iter()
            .enumerate()
            .map(|(seq, (turn, payload))| ThreadEvent { seq: seq as EventSeq + 1, thread_id, turn_id: turn, at: Utc::now(), payload })
            .collect();
        let cards: Vec<_> = project_transcript(&events)
            .into_iter()
            .filter_map(|row| match row {
                TranscriptEntry::PullRequestLinked { turn_id, link, .. } => Some((turn_id, link.number)),
                _ => None,
            })
            .collect();
        assert_eq!(cards, vec![(first, 7), (second, 8)]);
    }

    #[test]
    fn native_images_reload_once_per_turn_and_keep_the_original_source() {
        let thread_id = Uuid::new_v4();
        let turn_id = Uuid::new_v4();
        let image = EventPayload::ImageReceived {
            id: "image".into(),
            origin: EventOrigin::Root,
            source: "data:image/png;base64,YQ==".into(),
            media: None,
        };
        let events = [1, 2].map(|seq| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at: Utc::now(), payload: image.clone() });
        let serialized = serde_json::to_string(&events).unwrap();
        let reloaded: Vec<ThreadEvent> = serde_json::from_str(&serialized).unwrap();
        let rows = project_transcript(&reloaded);
        assert_eq!(rows.len(), 1);
        assert!(
            matches!(&rows[0], TranscriptEntry::Image { source, turn_id: row_turn, .. } if source == "data:image/png;base64,YQ==" && *row_turn == turn_id)
        );
    }

    #[test]
    fn runtime_projection_keeps_latest_snapshot_and_sorts_active_work_first() {
        let started_agent = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 0);
        let completed_agent = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Completed, 5);
        let stale_agent = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 2);
        let tied_agent = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 5);
        let process = runtime_task("process", RuntimeTaskKind::Process, RuntimeTaskStatus::Running, 3);
        let mut monitor = runtime_task("monitor", RuntimeTaskKind::Monitor, RuntimeTaskStatus::Waiting, 1);
        monitor.parent_id = Some("process".into());
        let events = vec![
            event(1, started_agent, |task| EventPayload::RuntimeTaskStarted { task }),
            event(2, process, |task| EventPayload::RuntimeTaskStarted { task }),
            event(3, monitor, |task| EventPayload::RuntimeTaskUpdated { task }),
            event(4, completed_agent, |task| EventPayload::RuntimeTaskCompleted { task }),
            // A delayed progress frame must not resurrect terminal work.
            event(5, stale_agent, |task| EventPayload::RuntimeTaskUpdated { task }),
            event(6, tied_agent, |task| EventPayload::RuntimeTaskUpdated { task }),
        ];

        let tasks = project_runtime_tasks(&events);
        assert_eq!(tasks.iter().map(|task| task.id.as_str()).collect::<Vec<_>>(), ["process", "monitor", "agent"]);
        assert_eq!(tasks.iter().filter(|task| task.id == "agent").count(), 1);
        assert_eq!(tasks[2].status, RuntimeTaskStatus::Completed);
        assert_eq!(
            project_transcript(&events)
                .iter()
                .filter_map(|row| match row {
                    TranscriptEntry::RuntimeTask { seq, task, .. } => Some((*seq, task.id.as_str(), task.status)),
                    _ => None,
                })
                .collect::<Vec<_>>(),
            [
                (1, "agent", RuntimeTaskStatus::Completed),
                (2, "process", RuntimeTaskStatus::Running),
                (3, "monitor", RuntimeTaskStatus::Waiting)
            ]
        );

        let summary = project_thread_activity(Uuid::from_u128(1), &tasks);
        assert_eq!(summary.state, Some(ThreadActivityState::Monitoring));
        assert_eq!(summary.active_agents, 0);
        assert_eq!(summary.active_processes, 1);
        assert_eq!(summary.active_monitors, 1);
    }

    #[test]
    fn runtime_projection_reactivates_only_an_explicitly_restarted_agent() {
        let running = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 0);
        let completed = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Completed, 1);
        let delayed = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 2);
        let resumed = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 3);
        let failed = runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Failed, 4);
        let events = vec![
            event(1, running, |task| EventPayload::RuntimeTaskStarted { task }),
            event(2, completed, |task| EventPayload::RuntimeTaskCompleted { task }),
            event(3, delayed, |task| EventPayload::RuntimeTaskUpdated { task }),
        ];
        let settled = project_runtime_tasks(&events);
        assert_eq!(settled[0].status, RuntimeTaskStatus::Completed);
        assert_eq!(project_thread_activity(Uuid::from_u128(1), &settled).active_agents, 0);

        let mut reused = events;
        reused.push(event(4, resumed, |task| EventPayload::RuntimeTaskStarted { task }));
        let active = project_runtime_tasks(&reused);
        assert_eq!(active[0].status, RuntimeTaskStatus::Running);
        assert_eq!(project_thread_activity(Uuid::from_u128(1), &active).active_agents, 1);

        reused.push(event(5, failed, |task| EventPayload::RuntimeTaskCompleted { task }));
        let failed = project_runtime_tasks(&reused);
        assert_eq!(failed[0].status, RuntimeTaskStatus::Failed);
        assert_eq!(project_thread_activity(Uuid::from_u128(1), &failed).active_agents, 0);

        reused.push(event(6, runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 5), |task| {
            EventPayload::RuntimeTaskStarted { task }
        }));
        reused.push(event(7, runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Interrupted, 6), |task| {
            EventPayload::RuntimeTaskCompleted { task }
        }));
        let interrupted = project_runtime_tasks(&reused);
        assert_eq!(interrupted[0].status, RuntimeTaskStatus::Interrupted);
        assert_eq!(project_thread_activity(Uuid::from_u128(1), &interrupted).active_agents, 0);
    }

    #[test]
    fn assistant_text_interleaved_with_a_tool_keeps_ordered_segments() {
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let message_id = Uuid::from_u128(3);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let tool = ToolCall { id: "call-1".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None };

        // One message id spans preamble → tool → answer (Claude's interleaving).
        let events = vec![
            ev(1, EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: "Let me look. ".into() }),
            ev(2, EventPayload::ToolCallStarted { call: tool.clone(), origin: EventOrigin::Root }),
            ev(
                3,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "call-1".into(),
                    output: serde_json::Value::Null,
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
            ev(4, EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: "Here is the answer.".into() }),
            ev(
                5,
                EventPayload::AssistantMessageCompleted {
                    message_id,
                    origin: EventOrigin::Root,
                    text: "Let me look. Here is the answer.".into(),
                    thinking: None,
                },
            ),
        ];

        let rendered: Vec<String> = project_transcript(&events)
            .iter()
            .map(|e| match e {
                TranscriptEntry::Assistant { seq, segment, text, complete, .. } => format!("assistant:{seq}:{segment}:{text}:{complete}"),
                TranscriptEntry::ToolCall { call, .. } => format!("tool:{}", call.id),
                _ => "other".into(),
            })
            .collect();

        assert_eq!(rendered, vec!["assistant:1:0:Let me look. :true", "tool:call-1", "assistant:4:1:Here is the answer.:true"]);
    }

    #[test]
    fn a_result_unknown_mark_persists_until_a_real_result_replaces_it() {
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let started = EventPayload::ToolCallStarted {
            call: ToolCall { id: "call-1".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
            origin: EventOrigin::Root,
        };
        let completed = |output: &str, is_error: bool, result_unknown: bool| EventPayload::ToolCallCompleted {
            tool_call_id: "call-1".into(),
            output: serde_json::Value::String(output.into()),
            output_omitted: false,
            stream_recoverable: false,
            is_error,
            result_unknown,
        };
        let unknown = vec![ev(1, started.clone()), ev(2, completed("The agent exited before finishing this tool call.", true, true))];
        assert!(matches!(
            project_transcript(&unknown).as_slice(),
            [TranscriptEntry::ToolCall { is_error: true, result_unknown: true, complete: true, .. }]
        ));
        // A result arriving through replay clears the mark.
        let mut replayed = unknown;
        replayed.push(ev(3, completed("done", false, false)));
        assert!(matches!(
            project_transcript(&replayed).as_slice(),
            [TranscriptEntry::ToolCall { is_error: false, result_unknown: false, complete: true, .. }]
        ));
    }

    /// `"\n- Har"`, then `between`, then `"nesses that need sign-in"`, all one root message.
    fn text_split_by(between: Vec<EventPayload>) -> Vec<String> {
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let message_id = Uuid::from_u128(3);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let delta = |text: &str| EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: text.into() };
        let mut payloads = vec![delta("\n- Har")];
        payloads.extend(between);
        payloads.push(delta("nesses that need sign-in"));
        let events: Vec<_> = payloads.into_iter().enumerate().map(|(index, payload)| ev(index as i64 + 1, payload)).collect();
        project_transcript(&events)
            .iter()
            .map(|entry| match entry {
                TranscriptEntry::Assistant { segment, text, .. } => format!("assistant:{segment}:{text}"),
                TranscriptEntry::ToolCall { call, .. } => format!("tool:{}", call.id),
                TranscriptEntry::RuntimeTask { .. } => "task".into(),
                _ => "other".into(),
            })
            .collect()
    }

    fn bash(id: &str, origin: EventOrigin) -> EventPayload {
        EventPayload::ToolCallStarted {
            call: ToolCall { id: id.into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
            origin,
        }
    }

    #[test]
    fn a_background_subagents_tool_calls_do_not_split_a_streamed_word() {
        let agent = || EventOrigin::Agent { task_id: "task-1".into(), provider_thread_id: None };
        let rendered = text_split_by(vec![bash("call-b", agent()), bash("call-c", agent())]);
        assert_eq!(rendered, vec!["assistant:0:\n- Harnesses that need sign-in", "tool:call-b", "tool:call-c"]);
    }

    #[test]
    fn a_launched_agents_tool_call_and_task_updates_do_not_split_a_streamed_word() {
        // The sequence stored behind the bug: the Agent launch, a delta, the
        // subagent's own tool call, two task updates, then the rest of the word.
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let message_id = Uuid::from_u128(3);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let delta = |text: &str| EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: text.into() };
        let launch = ToolCall { id: "launch".into(), name: "Agent".into(), input: serde_json::Value::Null, parent_id: None };
        let mut task = runtime_task("task-1", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 0);
        task.tool_call_id = Some("launch".into());
        let agent = EventOrigin::Agent { task_id: "task-1".into(), provider_thread_id: None };
        let events = vec![
            ev(1, EventPayload::ToolCallStarted { call: launch, origin: EventOrigin::Root }),
            ev(2, EventPayload::RuntimeTaskStarted { task: task.clone() }),
            ev(3, delta("\n- Har")),
            ev(4, bash("call-b", agent)),
            ev(5, EventPayload::RuntimeTaskUpdated { task: task.clone() }),
            ev(6, EventPayload::RuntimeTaskUpdated { task }),
            ev(7, delta("nesses that need sign-in")),
        ];
        let texts: Vec<String> = project_transcript(&events)
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Assistant { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(texts, vec!["\n- Harnesses that need sign-in"]);
    }

    #[test]
    fn a_root_tool_call_between_deltas_still_splits() {
        let rendered = text_split_by(vec![bash("call-b", EventOrigin::Root)]);
        assert_eq!(rendered, vec!["assistant:0:\n- Har", "tool:call-b", "assistant:1:nesses that need sign-in"]);
    }

    #[test]
    fn completion_only_suffix_after_a_tool_gets_its_own_sequence_row() {
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let message_id = Uuid::from_u128(3);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let events = vec![
            ev(1, EventPayload::AssistantTextDelta { message_id, origin: EventOrigin::Root, delta: "I will inspect. ".into() }),
            ev(
                2,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "call-1".into(), name: "read".into(), input: serde_json::Value::Null, parent_id: None },
                    origin: EventOrigin::Root,
                },
            ),
            ev(
                3,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "call-1".into(),
                    output: serde_json::Value::Null,
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
            ev(
                4,
                EventPayload::AssistantMessageCompleted {
                    message_id,
                    origin: EventOrigin::Root,
                    text: "I will inspect. Found it.".into(),
                    thinking: None,
                },
            ),
        ];

        let rows = project_transcript(&events);
        let assistant = rows
            .iter()
            .filter_map(|row| match row {
                TranscriptEntry::Assistant { seq, segment, text, .. } => Some((*seq, *segment, text.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(assistant, [(1, 0, "I will inspect. "), (4, 1, "Found it.")]);
    }

    #[test]
    fn reload_recovers_a_claude_continuation_emitted_after_a_provisional_result() {
        let events: Vec<ThreadEvent> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/claude-background-continuation.json"))
                .expect("valid captured fixture");
        let turn_id = Uuid::from_u128(0x12);
        let final_text = "Both subagents are back — this is the final answer.";

        let rows = project_transcript(&events);
        let assistant = rows
            .iter()
            .filter_map(|row| match row {
                TranscriptEntry::Assistant { id, turn_id: row_turn_id, text, .. } => Some((*id, *row_turn_id, text.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(assistant.len(), 2);
        assert_eq!(assistant[0].1, turn_id);
        assert_eq!(assistant[0].2, "Holding for the last agent.");
        assert_eq!(assistant[1].1, turn_id);
        assert_eq!(assistant[1].2, final_text);
    }

    #[test]
    fn resumed_process_keeps_each_segment_summary_and_preserves_tools_on_reload() {
        let events: Vec<ThreadEvent> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/claude-process-resumed.json")).unwrap();
        let live = project_transcript(&events[..6]);
        assert_eq!(
            live.iter().filter(|entry| matches!(entry, TranscriptEntry::TurnSummary { .. })).count(),
            1,
            "the settled segment keeps its summary while the report segment runs"
        );
        let rows = project_transcript(&events);
        assert_eq!(rows.iter().filter(|entry| matches!(entry, TranscriptEntry::User { .. })).count(), 1);
        assert_eq!(rows.iter().filter(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })).count(), 1);
        let summaries = rows
            .iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::TurnSummary { usage, terminal_message_id, .. } => Some((usage, terminal_message_id)),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(summaries.len(), 2, "each response segment keeps its own summary and fold");
        assert_eq!(summaries[1].0.input_tokens, 3);
        assert_eq!(*summaries[1].1, Some(Uuid::parse_str("00000000-0000-0000-0000-000000000015").unwrap()));

        // Older daemon shape: no resume/final completion event, and orphaned
        // follow-up tools/text. Reload retains those tools after the settled
        // segment, which keeps its own answer.
        let historical = events[..11]
            .iter()
            .filter(|event| !matches!(event.payload, EventPayload::TurnResumed))
            .cloned()
            .map(|mut event| {
                if event.seq > 6 {
                    event.turn_id = None;
                }
                event
            })
            .collect::<Vec<_>>();
        let rows = project_transcript(&historical);
        assert_eq!(rows.iter().filter(|entry| matches!(entry, TranscriptEntry::ToolCall { .. })).count(), 1);
        assert!(rows.iter().any(|entry| matches!(entry, TranscriptEntry::TurnSummary { terminal_message_id: Some(_), .. })));
    }

    #[test]
    fn captured_mixed_agent_turn_has_the_same_reload_projection() {
        let events: Vec<ThreadEvent> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/codex-mixed-agent-turn.json")).expect("valid captured fixture");
        let signature = project_transcript(&events)
            .iter()
            .map(|row| match row {
                TranscriptEntry::User { seq, .. } => format!("user:{seq}"),
                TranscriptEntry::Assistant { seq, text, .. } => format!("assistant:{seq}:{text}"),
                TranscriptEntry::ToolCall { seq, call, .. } => format!("tool:{seq}:{}", call.id),
                TranscriptEntry::RuntimeTask { seq, task, .. } => format!("task:{seq}:{}:{:?}", task.id, task.status),
                TranscriptEntry::TurnSummary { seq, .. } => format!("end:{seq}"),
                other => format!("other:{other:?}"),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            signature,
            [
                "user:1",
                "assistant:2:I’ll inspect the renderer first.",
                "tool:4:root-read",
                "tool:6:agent-call",
                "task:7:agent-task:Completed",
                "tool:8:child-search",
                "task:12:native-agent:Completed",
                "assistant:13:The ordered transcript is ready.",
                "end:15",
            ]
        );

        let tasks = project_runtime_tasks(&events);
        assert_eq!(
            tasks.iter().map(|task| (task.id.as_str(), task.started_seq, task.updated_seq)).collect::<Vec<_>>(),
            [("native-agent", 12, 18), ("agent-task", 7, 17),]
        );
    }

    #[test]
    fn large_settled_tool_results_are_omitted_from_the_cached_projection() {
        let thread_id = Uuid::from_u128(1);
        let turn_id = Uuid::from_u128(2);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let small = serde_json::json!("ok");
        let large = serde_json::json!("x".repeat(super::LARGE_TOOL_OUTPUT_BYTES + 1));
        let events = [
            ev(
                1,
                EventPayload::TurnStarted {
                    message_id: Uuid::from_u128(3),
                    message: UserMessage::text("hi"),
                    interaction_mode: Default::default(),
                },
            ),
            ev(
                2,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "small".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
                    origin: EventOrigin::Root,
                },
            ),
            ev(
                3,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "small".into(),
                    output: small.clone(),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
            ev(
                4,
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: "large".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None },
                    origin: EventOrigin::Root,
                },
            ),
            ev(
                5,
                EventPayload::ToolCallCompleted {
                    tool_call_id: "large".into(),
                    output: large.clone(),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            ),
        ];
        let full = project_transcript(&events);
        assert!(
            matches!(full.last(), Some(TranscriptEntry::ToolCall { output: Some(value), output_omitted: false, .. }) if value == &large)
        );
        let mut fold = super::TranscriptFold::omitting_tool_outputs();
        for event in &events {
            fold.apply(event);
        }
        let rows = fold.finish();
        let tools: Vec<_> = rows
            .iter()
            .filter_map(|row| match row {
                TranscriptEntry::ToolCall { call, output, output_omitted, .. } => Some((call.id.as_str(), output.clone(), *output_omitted)),
                _ => None,
            })
            .collect();
        assert_eq!(tools, vec![("small", Some(small), false), ("large", None, true)]);
    }

    #[test]
    fn json_payload_size_counts_structure_and_escaping() {
        let structured = serde_json::Value::Array(vec![serde_json::Value::Array(Vec::new()); 1024]);
        assert!(super::should_omit_tool_output(&structured));

        let escaped = serde_json::json!({ "text\n": "\\\"\n".repeat(512) });
        assert!(super::json_payload_bytes(&escaped) > escaped.to_string().len() - 1);
        assert!(super::should_omit_tool_output(&escaped));

        let at_limit = serde_json::Value::String("x".repeat(super::LARGE_TOOL_OUTPUT_BYTES - 2));
        assert_eq!(super::json_payload_bytes(&at_limit), super::LARGE_TOOL_OUTPUT_BYTES);
        assert!(!super::should_omit_tool_output(&at_limit));
        let over_limit = serde_json::Value::String("x".repeat(super::LARGE_TOOL_OUTPUT_BYTES - 1));
        assert_eq!(super::json_payload_bytes(&over_limit), super::LARGE_TOOL_OUTPUT_BYTES + 1);
        assert!(super::should_omit_tool_output(&over_limit));
    }

    #[test]
    fn active_agent_promotes_thread_activity_to_working() {
        let tasks = vec![
            runtime_task("monitor", RuntimeTaskKind::Monitor, RuntimeTaskStatus::Waiting, 0),
            runtime_task("agent", RuntimeTaskKind::Agent, RuntimeTaskStatus::Running, 1),
        ];

        let summary = project_thread_activity(Uuid::from_u128(1), &tasks);
        assert_eq!(summary.state, Some(ThreadActivityState::Working));
        assert_eq!(summary.active_agents, 1);
        assert_eq!(summary.active_monitors, 1);
    }
}

#[cfg(test)]
mod reconciliation_allocation_tests {
    use super::*;

    fn assistant_field_text(out: &[TranscriptEntry], indices: &[usize], field: AssistantField) -> String {
        indices
            .iter()
            .map(|index| match (&out[*index], field) {
                (TranscriptEntry::Assistant { text, .. }, AssistantField::Text) => text.as_str(),
                (TranscriptEntry::Assistant { thinking, .. }, AssistantField::Thinking) => thinking.as_deref().unwrap_or_default(),
                _ => "",
            })
            .collect()
    }

    /// Reconcile streamed slices with the provider's authoritative completed
    /// message while preserving every segment boundary that preceded a tool row.
    fn legacy_reconcile_assistant_field(out: &mut [TranscriptEntry], indices: &[usize], canonical: &str, field: AssistantField) {
        let pieces = indices
            .iter()
            .map(|index| match (&out[*index], field) {
                (TranscriptEntry::Assistant { text, .. }, AssistantField::Text) => text.clone(),
                (TranscriptEntry::Assistant { thinking, .. }, AssistantField::Thinking) => thinking.clone().unwrap_or_default(),
                _ => String::new(),
            })
            .collect::<Vec<_>>();
        let streamed = pieces.concat();
        if streamed == canonical {
            return;
        }

        let common_prefix =
            streamed.chars().zip(canonical.chars()).take_while(|(left, right)| left == right).map(|(ch, _)| ch.len_utf8()).sum::<usize>();
        let target_position = if streamed.is_empty() {
            if matches!(field, AssistantField::Thinking) { 0 } else { indices.len() - 1 }
        } else {
            let mut consumed = 0;
            pieces
                .iter()
                .position(|piece| {
                    let contains = common_prefix < consumed + piece.len();
                    consumed += piece.len();
                    contains
                })
                .unwrap_or(indices.len() - 1)
        };
        let consumed_before = pieces.iter().take(target_position).map(String::len).sum::<usize>();
        let keep = common_prefix.saturating_sub(consumed_before).min(pieces[target_position].len());
        let mut replacement = pieces[target_position][..keep].to_string();
        replacement.push_str(&canonical[common_prefix..]);

        for (position, index) in indices.iter().enumerate() {
            let value = if position < target_position {
                pieces[position].clone()
            } else if position == target_position {
                replacement.clone()
            } else {
                String::new()
            };
            if let TranscriptEntry::Assistant { text, thinking, .. } = &mut out[*index] {
                match field {
                    AssistantField::Text => *text = value,
                    AssistantField::Thinking => *thinking = (!value.is_empty()).then_some(value),
                }
            }
        }
    }

    fn rows(pieces: &[Option<&str>]) -> (Vec<TranscriptEntry>, Vec<usize>) {
        let mut out = Vec::new();
        let mut indices = Vec::new();
        for (segment, piece) in pieces.iter().enumerate() {
            indices.push(out.len());
            out.push(TranscriptEntry::Assistant {
                id: MessageId::nil(),
                turn_id: TurnId::nil(),
                seq: segment as i64 + 1,
                origin: Default::default(),
                segment: segment as u32,
                text: piece.unwrap_or_default().into(),
                thinking: piece.map(str::to_owned),
                thinking_complete: false,
                at: "2026-09-17T00:00:00Z".parse().unwrap(),
                complete: false,
            });
            out.push(TranscriptEntry::Notice {
                turn_id: TurnId::nil(),
                seq: segment as i64 + 1,
                level: NoticeLevel::Info,
                text: "separator".into(),
                at: "2026-09-17T00:00:00Z".parse().unwrap(),
                data: None,
                problem: None,
            });
        }
        (out, indices)
    }

    #[test]
    fn borrowed_reconciliation_matches_legacy_for_unicode_and_segment_boundaries() {
        let pieces = [None, Some(""), Some("a"), Some("ab"), Some("é"), Some("😀"), Some("e\u{301}"), Some("\n\0")];
        let canonical = ["", "a", "ab", "abc", "ba", "é", "éa", "😀", "😀é", "e\u{301}", "\u{301}", "\n\0", "ab\n\0tail"];
        for a in pieces {
            for b in pieces {
                for c in pieces {
                    for parts in [vec![a], vec![a, b], vec![a, b, c]] {
                        let (source, indices) = rows(&parts);
                        for text in canonical {
                            for field in [AssistantField::Text, AssistantField::Thinking] {
                                let expected_suffix = text.strip_prefix(&assistant_field_text(&source, &indices, field));
                                assert_eq!(assistant_field_suffix(&source, &indices, text, field), expected_suffix);
                                let mut expected = source.clone();
                                let mut actual = source.clone();
                                legacy_reconcile_assistant_field(&mut expected, &indices, text, field);
                                reconcile_assistant_field(&mut actual, &indices, text, field);
                                assert_eq!(
                                    serde_json::to_value(&actual).unwrap(),
                                    serde_json::to_value(&expected).unwrap(),
                                    "parts={parts:?}, canonical={text:?}"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn correction_keeps_prefix_string_and_frees_obsolete_tail() {
        let (mut out, indices) = rows(&[Some("keep "), Some("wrong "), Some("old tail")]);
        let pointer = match &out[indices[0]] {
            TranscriptEntry::Assistant { text, .. } => text.as_ptr(),
            _ => unreachable!(),
        };
        reconcile_assistant_field(&mut out, &indices, "keep corrected", AssistantField::Text);
        let TranscriptEntry::Assistant { text, .. } = &out[indices[0]] else { unreachable!() };
        assert_eq!(text.as_ptr(), pointer);
        assert_eq!(text, "keep ");
        let TranscriptEntry::Assistant { text, .. } = &out[indices[1]] else { unreachable!() };
        assert_eq!(text, "corrected");
        let TranscriptEntry::Assistant { text, .. } = &out[indices[2]] else { unreachable!() };
        assert_eq!(text.capacity(), 0);
    }

    #[test]
    fn empty_indices_are_a_noop() {
        let (mut out, _) = rows(&[Some("unchanged")]);
        let before = serde_json::to_value(&out).unwrap();
        reconcile_assistant_field(&mut out, &[], "replacement", AssistantField::Text);
        assert_eq!(serde_json::to_value(&out).unwrap(), before);
    }
}

#[cfg(test)]
mod rotation_tests {
    use super::*;

    fn event(seq: EventSeq, turn_id: Option<TurnId>, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id, at: chrono::Utc::now(), payload }
    }

    fn harness(kind: ProviderKind) -> HarnessRef {
        HarnessRef { kind, model: None }
    }

    #[test]
    fn a_rotation_is_one_row_pending_until_it_settles_and_edits_update_it_in_place() {
        let turn = TurnId::from_u128(7);
        let started = |seq, id: &str| {
            event(
                seq,
                None,
                EventPayload::ContextRotationStarted {
                    rotation_id: id.into(),
                    reason: RotationReason::Budget,
                    used_tokens: 210_000,
                    window_tokens: Some(1_000_000),
                },
            )
        };
        let mut events = vec![
            event(
                1,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(1),
                    message: UserMessage::text("hi"),
                    interaction_mode: Default::default(),
                },
            ),
            event(
                2,
                Some(turn),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            ),
            started(3, "r1"),
        ];
        let rows = project_transcript(&events);
        let Some(TranscriptEntry::Rotation { turn_id, seq, pending, used_tokens, handoff_status, .. }) = rows.last() else {
            panic!("{rows:?}")
        };
        assert_eq!((*turn_id, *seq, *pending, *used_tokens, handoff_status.is_none()), (turn, 3, true, 210_000, true));

        events.push(event(
            4,
            None,
            EventPayload::ContextRotated {
                rotation_id: "r1".into(),
                reason: RotationReason::Budget,
                handoff: Some("## Goals\nShip.".into()),
                handoff_status: HandoffStatus::Written,
                carried: RotationCarried { children: 2, ..Default::default() },
                from: harness(ProviderKind::ClaudeCode),
                to: harness(ProviderKind::ClaudeCode),
                session_kept: false,
            },
        ));
        events.push(event(5, None, EventPayload::HandoffEdited { rotation_id: "r1".into(), text: "## Goals\nShip it.".into() }));
        let rows = project_transcript(&events);
        let rotations: Vec<_> = rows.iter().filter(|row| matches!(row, TranscriptEntry::Rotation { .. })).collect();
        assert_eq!(rotations.len(), 1, "the settled rotation replaces its pending row");
        let TranscriptEntry::Rotation { seq, pending, handoff, handoff_status, edited, carried, to, .. } = rotations[0] else {
            unreachable!()
        };
        assert_eq!((*seq, *pending, *edited), (3, false, true));
        assert_eq!(handoff.as_deref(), Some("## Goals\nShip it."));
        assert_eq!(handoff_status.as_ref(), Some(&HandoffStatus::Written));
        assert_eq!(carried.as_ref().map(|carried| carried.children), Some(2));
        assert_eq!(to.as_ref().map(|to| to.kind), Some(ProviderKind::ClaudeCode));

        // A second refresh that never finished (a restart) stays pending; an
        // edit of an unknown rotation changes nothing.
        events.push(started(6, "r2"));
        events.push(event(7, None, EventPayload::HandoffEdited { rotation_id: "nope".into(), text: "x".into() }));
        let rows = project_transcript(&events);
        let pending: Vec<bool> =
            rows.iter().filter_map(|row| if let TranscriptEntry::Rotation { pending, .. } = row { Some(*pending) } else { None }).collect();
        assert_eq!(pending, vec![false, true]);
    }

    #[test]
    fn retry_warnings_merge_under_their_identity_and_a_recovered_reconnect_clears() {
        let turn = TurnId::from_u128(11);
        let notice = |seq: i64, text: &str, kind: &str, key: &str| {
            event(
                seq,
                Some(turn),
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Warning,
                    text: text.into(),
                    data: Some(serde_json::json!({ "kind": kind, "key": key })),
                    problem: None,
                },
            )
        };
        let started = event(
            1,
            Some(turn),
            EventPayload::TurnStarted {
                message_id: MessageId::from_u128(1),
                message: UserMessage::text("hi"),
                interaction_mode: Default::default(),
            },
        );
        // Three consecutive retries are one entry showing the latest attempt;
        // a changed reason starts a new entry.
        let rows = project_transcript(&[
            started.clone(),
            notice(2, "Retrying in 1 s (attempt 1 of 10).", "provider_retry", "overloaded_error"),
            notice(3, "Retrying in 2 s (attempt 2 of 10).", "provider_retry", "overloaded_error"),
            notice(4, "Retrying in 4 s (attempt 3 of 10).", "provider_retry", "overloaded_error"),
            notice(5, "Retrying in 1 s (attempt 1 of 10).", "provider_retry", "ECONNRESET"),
        ]);
        let texts: Vec<_> = rows
            .iter()
            .filter_map(|row| match row {
                TranscriptEntry::Notice { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(texts, ["Retrying in 4 s (attempt 3 of 10).", "Retrying in 1 s (attempt 1 of 10)."], "{rows:?}");
        // A reconnect warning merges the same way, then recovery clears it
        // with no leftover entry.
        let cleared = event(
            5,
            Some(turn),
            EventPayload::ProviderNotice {
                level: NoticeLevel::Info,
                text: String::new(),
                data: Some(serde_json::json!({ "kind": "stream_reconnect_cleared" })),
                problem: None,
            },
        );
        let rows = project_transcript(&[
            started,
            notice(2, "Reconnecting... 2/5 (retrying)", "stream_reconnect", "responseStreamDisconnected"),
            notice(3, "Reconnecting... 3/5 (retrying)", "stream_reconnect", "responseStreamDisconnected"),
            cleared,
        ]);
        assert!(!rows.iter().any(|row| matches!(row, TranscriptEntry::Notice { .. })), "recovery leaves no reconnect entry: {rows:?}");
    }

    #[test]
    fn imported_history_is_one_block_before_the_first_turn_and_move_notices_keep_their_data() {
        let turn = TurnId::from_u128(7);
        let items = vec![
            HistoryItem { role: HistoryRole::User, text: "Fix the login".into(), at: None, tool: None },
            HistoryItem { role: HistoryRole::Tool, text: "Bash: cargo test".into(), at: None, tool: Some("Bash".into()) },
        ];
        let data = serde_json::json!({ "kind": "move", "machine_id": "m-2", "thread_id": "t-9" });
        let events = vec![
            event(
                1,
                None,
                EventPayload::HistoryImported {
                    from_machine: "m-1".into(),
                    from_machine_name: "Mac".into(),
                    from_thread: ThreadId::from_u128(3),
                    from_title: "Fix login".into(),
                    items: items.clone(),
                    omitted: 4,
                },
            ),
            event(
                2,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(1),
                    message: UserMessage::text("Pick it up"),
                    interaction_mode: Default::default(),
                },
            ),
            event(
                3,
                Some(turn),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            ),
            event(
                4,
                None,
                EventPayload::ProviderNotice {
                    level: NoticeLevel::Info,
                    text: "Continued on satyamas · open".into(),
                    data: Some(data.clone()),
                    problem: None,
                },
            ),
        ];
        let rows = project_transcript(&events);
        let TranscriptEntry::History { seq, from_machine_name, from_thread, from_title, items: carried, omitted, .. } = &rows[0] else {
            panic!("the history comes first: {rows:?}");
        };
        assert_eq!(
            (*seq, from_machine_name.as_str(), *from_thread, from_title.as_str(), *omitted),
            (1, "Mac", ThreadId::from_u128(3), "Fix login", 4)
        );
        assert_eq!(carried, &items);
        assert!(matches!(rows[1], TranscriptEntry::User { .. }));
        let notices: Vec<_> =
            rows.iter().filter(|row| matches!(row, TranscriptEntry::Notice { data: Some(found), .. } if *found == data)).collect();
        assert_eq!(notices.len(), 1, "a move notice written between turns lands under the last one: {rows:?}");
    }

    #[test]
    fn a_failed_turn_and_an_error_notice_carry_their_problem_for_every_kind() {
        use koko_protocol::rpc::{Problem, ProblemKind};
        let kinds = [
            ProblemKind::ToolMissing,
            ProblemKind::SignedOut,
            ProblemKind::Permission,
            ProblemKind::Offline,
            ProblemKind::Conflict,
            ProblemKind::InvalidInput,
            ProblemKind::NotFound,
            ProblemKind::UpdateNeeded,
            ProblemKind::Internal,
        ];
        for kind in kinds {
            let turn = TurnId::from_u128(9);
            let problem = Problem::new(kind, format!("{kind:?} detail")).with_subject("claude");
            let events = vec![
                event(
                    1,
                    Some(turn),
                    EventPayload::TurnStarted {
                        message_id: MessageId::from_u128(1),
                        message: UserMessage::text("hi"),
                        interaction_mode: Default::default(),
                    },
                ),
                event(
                    2,
                    Some(turn),
                    EventPayload::ProviderNotice {
                        level: NoticeLevel::Error,
                        text: "notice".into(),
                        data: None,
                        problem: Some(problem.clone()),
                    },
                ),
                event(
                    3,
                    Some(turn),
                    EventPayload::TurnFailed {
                        error: format!("{kind:?} detail"),
                        problem: Some(problem.clone()),
                        usage: None,
                        cost_usd: None,
                    },
                ),
            ];
            let rows = project_transcript(&events);
            let failed = rows.iter().find_map(|row| match row {
                TranscriptEntry::TurnSummary { error, problem, .. } => Some((error.clone(), problem.clone())),
                _ => None,
            });
            assert_eq!(failed, Some((Some(format!("{kind:?} detail")), Some(problem.clone()))), "{kind:?}");
            assert!(
                rows.iter().any(|row| matches!(row, TranscriptEntry::Notice { problem: Some(found), .. } if *found == problem)),
                "{kind:?}: {rows:?}"
            );
        }
    }

    #[test]
    fn a_failure_stored_before_problems_existed_still_projects_without_one() {
        let old: EventPayload = serde_json::from_str(r#"{"kind":"turn_failed","error":"weekly quota"}"#).unwrap();
        assert!(matches!(&old, EventPayload::TurnFailed { problem: None, .. }));
        let notice: EventPayload = serde_json::from_str(r#"{"kind":"provider_notice","level":"error","text":"x","data":null}"#).unwrap();
        assert!(matches!(&notice, EventPayload::ProviderNotice { problem: None, .. }));
        let turn = TurnId::from_u128(3);
        let rows = project_transcript(&[event(1, Some(turn), old)]);
        assert!(matches!(&rows[..], [TranscriptEntry::TurnSummary { error: Some(error), problem: None, .. }] if error == "weekly quota"));
        // Absent on the wire when there is none, so old clients see the same JSON as before.
        let json =
            serde_json::to_string(&EventPayload::TurnFailed { error: "x".into(), problem: None, usage: None, cost_usd: None }).unwrap();
        assert!(!json.contains("problem"), "{json}");
        assert!(!json.contains("usage"), "{json}");
    }

    #[test]
    fn a_failed_turn_projects_the_usage_it_reported_marked_partial() {
        let turn = TurnId::from_u128(4);
        let usage = Usage { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 50, ..Default::default() };
        let rows = project_transcript(&[event(
            1,
            Some(turn),
            EventPayload::TurnFailed { error: "boom".into(), problem: None, usage: Some(usage.clone()), cost_usd: Some(1.25) },
        )]);
        assert!(
            matches!(
                &rows[..],
                [TranscriptEntry::TurnSummary { usage: found, cost_usd: Some(cost), partial: true, .. }]
                    if *found == usage && *cost == 1.25
            ),
            "{rows:?}"
        );
        // A failure that reported nothing stays zero and unmarked.
        let rows = project_transcript(&[event(
            1,
            Some(turn),
            EventPayload::TurnFailed { error: "boom".into(), problem: None, usage: None, cost_usd: None },
        )]);
        assert!(
            matches!(
                &rows[..],
                [TranscriptEntry::TurnSummary { usage, cost_usd: None, partial: false, .. }] if usage.is_zero()
            ),
            "{rows:?}"
        );
    }

    #[test]
    fn a_fork_notice_between_turns_keeps_its_data_and_lands_under_the_last_turn() {
        let turn = TurnId::from_u128(7);
        let completed = |seq| {
            event(
                seq,
                Some(turn),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            )
        };
        let notice = |seq, text: &str, data| {
            event(seq, None, EventPayload::ProviderNotice { level: NoticeLevel::Info, text: text.into(), data, problem: None })
        };
        let data = serde_json::json!({ "kind": "fork", "machine_id": "m-2", "machine_name": "satyamas", "thread_id": "t-9" });
        let events = vec![
            event(
                1,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(1),
                    message: UserMessage::text("hi"),
                    interaction_mode: Default::default(),
                },
            ),
            completed(2),
            notice(3, "Forked to satyamas · open", Some(data.clone())),
            // Other notices written between turns stay out of the transcript, as before.
            notice(4, "Something else", Some(serde_json::json!({ "kind": "other" }))),
            notice(5, "Plain", None),
        ];
        let rows = project_transcript(&events);
        let notices: Vec<_> = rows
            .iter()
            .filter_map(|row| {
                if let TranscriptEntry::Notice { turn_id, text, data, .. } = row {
                    Some((*turn_id, text.clone(), data.clone()))
                } else {
                    None
                }
            })
            .collect();
        assert_eq!(notices, vec![(turn, "Forked to satyamas · open".to_string(), Some(data))]);
    }

    #[test]
    fn a_rotation_resets_the_context_meter_but_keeps_plan_limits() {
        let usage = |used| ProviderUsage {
            context: Some(ContextUsage { used_tokens: used, window_tokens: 1_000 }),
            limits: Some(vec![UsageLimit {
                name: "5h".into(),
                used_percent: 10.0,
                window_minutes: Some(300),
                resets_at: None,
                resets_text: None,
            }]),
            prompt_cache: None,
        };
        let rotated = |seq, session_kept| {
            event(
                seq,
                None,
                EventPayload::ContextRotated {
                    rotation_id: format!("r{seq}"),
                    reason: RotationReason::Manual,
                    handoff: None,
                    handoff_status: HandoffStatus::Missing { why: "timed out".into() },
                    carried: RotationCarried::default(),
                    from: harness(ProviderKind::Codex),
                    to: harness(ProviderKind::Codex),
                    session_kept,
                },
            )
        };
        let mut events = vec![event(1, None, EventPayload::ProviderUsageUpdated { usage: usage(900) }), rotated(2, false)];
        let projected = project_provider_usage(&events);
        assert!(projected.context.is_none());
        assert_eq!(projected.limits.map(|limits| limits.len()), Some(1));

        // A refresh that failed before the release kept the old session and its context.
        events.push(event(3, None, EventPayload::ProviderUsageUpdated { usage: usage(400) }));
        events.push(rotated(4, true));
        assert_eq!(project_provider_usage(&events).context.map(|context| context.used_tokens), Some(400));
    }

    /// Row signatures shared with `packages/koko-client/tests/transcript.test.mjs`: the reload projector and the
    /// live reducer must read each captured rotation the same way.
    #[test]
    fn rotation_fixtures_project_to_the_shared_signatures() {
        let expected: std::collections::BTreeMap<String, Vec<String>> =
            serde_json::from_str(include_str!("../../../fixtures/transcript/coordinator-rotation.expected.json")).unwrap();
        let fixtures = [
            ("coordinator-rotation-pending", include_str!("../../../fixtures/transcript/coordinator-rotation-pending.json")),
            ("coordinator-rotation-written", include_str!("../../../fixtures/transcript/coordinator-rotation-written.json")),
            ("coordinator-rotation-missing", include_str!("../../../fixtures/transcript/coordinator-rotation-missing.json")),
            ("coordinator-rotation-edited", include_str!("../../../fixtures/transcript/coordinator-rotation-edited.json")),
            ("coordinator-rotation-harness-switch", include_str!("../../../fixtures/transcript/coordinator-rotation-harness-switch.json")),
        ];
        assert_eq!(fixtures.len(), expected.len());
        for (name, source) in fixtures {
            let events: Vec<ThreadEvent> = serde_json::from_str(source).unwrap_or_else(|e| panic!("{name}: {e}"));
            let signature: Vec<String> = project_transcript(&events)
                .iter()
                .filter(|row| {
                    matches!(row, TranscriptEntry::User { .. } | TranscriptEntry::TurnSummary { .. } | TranscriptEntry::Rotation { .. })
                })
                .map(|row| match row {
                    TranscriptEntry::User { seq, .. } => format!("user:{seq}"),
                    TranscriptEntry::TurnSummary { seq, .. } => format!("end:{seq}"),
                    TranscriptEntry::Rotation { turn_id, seq, reason, pending, handoff, handoff_status, edited, carried, to, .. } => {
                        let turn = turn_id.to_string();
                        format!(
                            "rotation:{seq}:{}:{}:{}:{}:{}:{}:{}:turn={}",
                            if *pending { "pending" } else { "settled" },
                            reason.as_str(),
                            match handoff_status {
                                None => "-",
                                Some(HandoffStatus::Written) => "written",
                                Some(HandoffStatus::Missing { .. }) => "missing",
                            },
                            if *edited { "edited" } else { "unedited" },
                            handoff.as_deref().map_or("-".to_string(), |text| format!(
                                "{}/{}",
                                text.lines().next().unwrap_or_default(),
                                text.lines().count()
                            )),
                            carried
                                .as_ref()
                                .map_or("-".to_string(), |c| format!("{}/{}/{}/{}", c.children, c.pull_requests, c.tasks, c.commits)),
                            to.as_ref().map_or("-", |to| to.kind.as_str()),
                            &turn[turn.len() - 2..],
                        )
                    }
                    _ => unreachable!(),
                })
                .collect();
            assert_eq!(signature, expected[name], "{name}");
        }
    }
}

#[cfg(test)]
mod account_switch_tests {
    use super::*;

    fn event(seq: EventSeq, turn_id: Option<TurnId>, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id, at: chrono::Utc::now(), payload }
    }

    #[test]
    fn switches_and_waits_are_notices_under_the_last_turn_with_their_fields() {
        let turn = TurnId::from_u128(9);
        let personal = ProviderInstance { kind: ProviderKind::Codex, instance: "default".into() };
        let work = ProviderInstance { kind: ProviderKind::Codex, instance: "work".into() };
        let until = chrono::Utc::now() + chrono::Duration::hours(2);
        let events = vec![
            event(
                1,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: uuid::Uuid::nil(),
                    message: UserMessage::text("task"),
                    interaction_mode: Default::default(),
                },
            ),
            event(
                2,
                Some(turn),
                EventPayload::TurnFailed { error: "You've hit your usage limit".into(), problem: None, usage: None, cost_usd: None },
            ),
            event(
                3,
                None,
                EventPayload::AccountSwitched {
                    from: personal.clone(),
                    to: work.clone(),
                    reason: AccountSwitchReason::Limit,
                    text: "Continuing on Work".into(),
                },
            ),
            event(4, None, EventPayload::AccountWait { until, account: Some(work.clone()), text: "Waiting".into() }),
            event(5, None, EventPayload::AccountWaitEnded { account: Some(work.clone()), cancelled: true, text: "Stopped waiting".into() }),
        ];
        let notices = project_transcript(&events)
            .into_iter()
            .filter_map(|entry| match entry {
                TranscriptEntry::Notice { turn_id, text, data, .. } => Some((turn_id, text, data.unwrap())),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(notices.len(), 3);
        assert!(notices.iter().all(|(id, _, _)| *id == turn));
        assert_eq!(notices[0].1, "Continuing on Work");
        assert_eq!(notices[0].2["kind"], "account_switched");
        assert_eq!(notices[0].2["reason"], "limit");
        assert_eq!(notices[0].2["from"]["instance"], "default");
        assert_eq!(notices[0].2["to"]["instance"], "work");
        assert_eq!(notices[1].2["kind"], "account_wait");
        assert_eq!(notices[1].2["account"]["instance"], "work");
        assert!(notices[1].2["until"].is_string());
        assert_eq!(notices[2].2["kind"], "account_wait_ended");
        assert_eq!(notices[2].2["cancelled"], true);
        // The wire shape clients read.
        let wire = serde_json::to_value(&events[2]).unwrap();
        assert_eq!(wire["kind"], "account_switched");
        assert_eq!(wire["to"]["instance"], "work");
    }
}

#[cfg(test)]
mod session_marker_tests {
    use super::*;

    fn event(seq: EventSeq, turn_id: Option<TurnId>, payload: EventPayload) -> ThreadEvent {
        ThreadEvent { seq, thread_id: ThreadId::nil(), turn_id, at: chrono::Utc::now(), payload }
    }

    fn done() -> EventPayload {
        EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 1,
            terminal_message_id: None,
            quiet: false,
        }
    }

    #[test]
    fn a_clear_and_a_settings_change_are_one_line_each_after_the_turn_they_followed() {
        let (t1, t2) = (TurnId::from_u128(1), TurnId::from_u128(2));
        let provider = ProviderInstance::default_for(ProviderKind::ClaudeCode);
        let events = vec![
            event(
                1,
                Some(t1),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(11),
                    message: UserMessage::text("one"),
                    interaction_mode: Default::default(),
                },
            ),
            event(2, Some(t1), done()),
            event(3, None, EventPayload::SessionCleared { previous_session_id: Some("a".into()), provider: provider.clone() }),
            event(
                4,
                None,
                EventPayload::TurnSettingsChanged {
                    provider,
                    model: Some("opus".into()),
                    effort: Some("high".into()),
                    previous_model: None,
                    previous_effort: None,
                },
            ),
            event(
                5,
                Some(t2),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(12),
                    message: UserMessage::text("two"),
                    interaction_mode: Default::default(),
                },
            ),
        ];
        let rows = project_transcript(&events);
        let shape: Vec<_> = rows
            .iter()
            .map(|row| match row {
                TranscriptEntry::User { turn_id, .. } => ("user", *turn_id),
                TranscriptEntry::TurnSummary { turn_id, .. } => ("summary", *turn_id),
                TranscriptEntry::SessionCleared { turn_id, .. } => ("cleared", *turn_id),
                TranscriptEntry::SettingsChanged { turn_id, .. } => ("settings", *turn_id),
                _ => ("other", TurnId::nil()),
            })
            .collect();
        assert_eq!(shape, [("user", t1), ("summary", t1), ("cleared", t1), ("settings", t1), ("user", t2)]);
    }

    #[test]
    fn a_context_change_and_a_finished_agent_update_are_lines_after_the_turn_they_followed() {
        let (t1, t2) = (TurnId::from_u128(1), TurnId::from_u128(2));
        let started = |id: u128, text: &str| EventPayload::TurnStarted {
            message_id: MessageId::from_u128(id),
            message: UserMessage::text(text),
            interaction_mode: Default::default(),
        };
        let update = |outcome| EventPayload::SendAgentUpdateWaitEnded {
            message_id: MessageId::from_u128(12),
            provider: ProviderKind::Codex,
            outcome,
            text: String::new(),
        };
        let events = vec![
            event(1, Some(t1), started(11, "one")),
            event(2, Some(t1), done()),
            event(
                3,
                None,
                EventPayload::TurnContextChanged {
                    permission_mode: Some(PermissionMode::FullAccess),
                    previous_permission_mode: Some(PermissionMode::Supervised),
                    branch: None,
                    previous_branch: None,
                },
            ),
            event(4, None, update(AgentUpdateWaitOutcome::Failed)),
            event(5, None, update(AgentUpdateWaitOutcome::Succeeded)),
            event(6, Some(t2), started(12, "two")),
        ];
        let rows = project_transcript(&events);
        let shape: Vec<_> = rows
            .iter()
            .map(|row| match row {
                TranscriptEntry::User { turn_id, .. } => ("user", *turn_id),
                TranscriptEntry::TurnSummary { turn_id, .. } => ("summary", *turn_id),
                TranscriptEntry::ContextChanged { turn_id, permission_mode: Some(PermissionMode::FullAccess), .. } => ("context", *turn_id),
                TranscriptEntry::AgentUpdated { turn_id, provider: ProviderKind::Codex, .. } => ("updated", *turn_id),
                _ => ("other", TurnId::nil()),
            })
            .collect();
        assert_eq!(
            shape,
            [("user", t1), ("summary", t1), ("context", t1), ("updated", t1), ("user", t2)],
            "a failed update leaves no line"
        );
    }

    #[test]
    fn drain_settled_writes_old_turns_out_and_keeps_the_last_turn_whole() {
        use chrono::{TimeZone, Utc};
        use uuid::Uuid;
        let thread_id = Uuid::from_u128(1);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, turn, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn), at, payload };
        let turn = |n: u128| TurnId::from_u128(n);
        let done = |id: u128, text: &str| EventPayload::AssistantMessageCompleted {
            message_id: MessageId::from_u128(id),
            origin: EventOrigin::Root,
            text: text.into(),
            thinking: None,
        };
        let summary = || EventPayload::TurnCompleted {
            stop_reason: StopReason::Completed,
            usage: Usage::default(),
            cost_usd: None,
            duration_ms: 10,
            terminal_message_id: None,
            quiet: false,
        };
        let events = vec![
            ev(
                1,
                turn(2),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(11),
                    message: UserMessage::text("one"),
                    interaction_mode: Default::default(),
                },
            ),
            ev(2, turn(2), done(51, "first answer")),
            ev(3, turn(2), summary()),
            ev(
                4,
                turn(3),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(12),
                    message: UserMessage::text("two"),
                    interaction_mode: Default::default(),
                },
            ),
            ev(5, turn(3), done(52, "second answer")),
            ev(6, turn(3), summary()),
            ev(
                7,
                turn(4),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(13),
                    message: UserMessage::text("three"),
                    interaction_mode: Default::default(),
                },
            ),
        ];
        let mut fold = super::TranscriptFold::default();
        for event in &events {
            fold.apply(event);
        }
        let drained = fold.drain_settled();
        assert_eq!(drained.len(), 6, "two settled turns drain, the live turn stays");
        assert_eq!(fold.rows().len(), 1);
        let mut all = drained;
        all.extend(fold.finish());
        assert_eq!(serde_json::to_value(&all).unwrap(), serde_json::to_value(project_transcript(&events)).unwrap());
    }

    #[test]
    fn drain_settled_stops_at_an_unsettled_row() {
        use chrono::{TimeZone, Utc};
        use uuid::Uuid;
        let thread_id = Uuid::from_u128(1);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, turn, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn), at, payload };
        let tool = ToolCall { id: "call-1".into(), name: "bash".into(), input: serde_json::Value::Null, parent_id: None };
        let events = vec![
            ev(
                1,
                TurnId::from_u128(2),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(11),
                    message: UserMessage::text("one"),
                    interaction_mode: Default::default(),
                },
            ),
            // A tool call that never completed blocks the prefix behind it.
            ev(2, TurnId::from_u128(2), EventPayload::ToolCallStarted { call: tool, origin: EventOrigin::Root }),
            ev(
                3,
                TurnId::from_u128(3),
                EventPayload::TurnStarted {
                    message_id: MessageId::from_u128(12),
                    message: UserMessage::text("two"),
                    interaction_mode: Default::default(),
                },
            ),
        ];
        let mut fold = super::TranscriptFold::default();
        for event in &events {
            fold.apply(event);
        }
        let drained = fold.drain_settled();
        assert_eq!(drained.len(), 1, "only the prompt before the running tool drains");
        assert_eq!(fold.rows().len(), 2);
    }

    #[test]
    fn pal_consultation_single_streaming_and_completion() {
        use chrono::{TimeZone, Utc};
        use uuid::Uuid;
        let thread_id = Uuid::from_u128(1);
        let msg_id = MessageId::from_u128(10);
        let consult_id = Uuid::from_u128(20);
        let pal_id = Uuid::from_u128(30);
        let lane_id = ThreadId::from_u128(40);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: None, at, payload };
        let events = vec![
            ev(
                1,
                EventPayload::PalMentionSent {
                    message_id: msg_id,
                    message: UserMessage::text("@Riri check this"),
                    pal_mentions: vec![ThreadPalMention { pal_id, display_name: "Riri".into() }],
                    reply_to_consultation_id: None,
                },
            ),
            ev(
                2,
                EventPayload::PalConsultationStarted {
                    consultation_id: consult_id,
                    source_message_id: msg_id,
                    pal_id,
                    pal_name: "Riri".into(),
                    pal_avatar: Some(PalAvatar::Emoji { emoji: "🦊".into() }),
                    pal_hue: Some(28),
                    lane_thread_id: lane_id,
                    lane_turn_id: Some(TurnId::from_u128(50)),
                },
            ),
            ev(
                3,
                EventPayload::PalConsultationDelta {
                    consultation_id: consult_id,
                    pal_id,
                    text_delta: Some("Hello ".into()),
                    tool_activity: Some(PalConsultationToolActivity {
                        id: "tool-1".into(),
                        name: "read".into(),
                        summary: "src/lib.rs".into(),
                        completed: false,
                        is_error: false,
                    }),
                },
            ),
            ev(
                4,
                EventPayload::PalConsultationDelta {
                    consultation_id: consult_id,
                    pal_id,
                    text_delta: Some("world.".into()),
                    tool_activity: Some(PalConsultationToolActivity {
                        id: "tool-1".into(),
                        name: "read".into(),
                        summary: "src/lib.rs (42 lines)".into(),
                        completed: true,
                        is_error: false,
                    }),
                },
            ),
        ];

        // While running, streamed text and upserted tool activity appear.
        let running = project_transcript(&events);
        assert_eq!(running.len(), 2);
        assert!(matches!(
            &running[0],
            TranscriptEntry::User { id, turn_id, pal_mentions, .. }
                if *id == msg_id && *turn_id == msg_id && pal_mentions.len() == 1
        ));
        assert!(matches!(
            &running[1],
            TranscriptEntry::PalConsultation { id, source_message_id, turn_id, status: PalConsultationStatus::Running, text, tools, .. }
                if *id == consult_id && *source_message_id == msg_id && *turn_id == msg_id
                    && text == "Hello world."
                    && tools.len() == 1
                    && tools[0].completed
                    && tools[0].summary == "src/lib.rs (42 lines)"
        ));

        // Completion replaces text, records duration, and preserves tools if completion omits them.
        let mut completed_events = events.clone();
        completed_events.push(ev(
            5,
            EventPayload::PalConsultationCompleted {
                consultation_id: consult_id,
                pal_id,
                status: PalConsultationStatus::Completed,
                text: "Final answer.".into(),
                error: None,
                duration_ms: Some(412),
                tools: Vec::new(),
            },
        ));
        let settled = project_transcript(&completed_events);
        assert!(matches!(
            &settled[1],
            TranscriptEntry::PalConsultation { status: PalConsultationStatus::Completed, text, error: None, duration_ms: Some(412), tools, .. }
                if text == "Final answer." && tools.len() == 1 && tools[0].completed
        ));

        // Replay after reload produces identical entries.
        let replayed = project_transcript(&completed_events);
        assert_eq!(serde_json::to_value(&replayed).unwrap(), serde_json::to_value(&settled).unwrap());
    }

    #[test]
    fn pal_consultation_concurrent_interleaving_stop_failure_and_idempotency() {
        use chrono::{TimeZone, Utc};
        use uuid::Uuid;
        let thread_id = Uuid::from_u128(1);
        let msg_id = MessageId::from_u128(10);
        let turn_id = TurnId::from_u128(11);
        let c1 = Uuid::from_u128(21);
        let c2 = Uuid::from_u128(22);
        let p1 = Uuid::from_u128(31);
        let p2 = Uuid::from_u128(32);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let ev = |seq, payload| ThreadEvent { seq, thread_id, turn_id: Some(turn_id), at, payload };
        let events = vec![
            ev(
                1,
                EventPayload::PalMentionSent {
                    message_id: msg_id,
                    message: UserMessage::text("@A @B compare"),
                    pal_mentions: vec![
                        ThreadPalMention { pal_id: p1, display_name: "A".into() },
                        ThreadPalMention { pal_id: p2, display_name: "B".into() },
                    ],
                    reply_to_consultation_id: None,
                },
            ),
            // Duplicate PalMentionSent must be ignored.
            ev(
                2,
                EventPayload::PalMentionSent {
                    message_id: msg_id,
                    message: UserMessage::text("@A @B compare"),
                    pal_mentions: vec![ThreadPalMention { pal_id: p1, display_name: "A".into() }],
                    reply_to_consultation_id: None,
                },
            ),
            ev(
                3,
                EventPayload::PalConsultationStarted {
                    consultation_id: c1,
                    source_message_id: msg_id,
                    pal_id: p1,
                    pal_name: "A".into(),
                    pal_avatar: None,
                    pal_hue: None,
                    lane_thread_id: ThreadId::from_u128(41),
                    lane_turn_id: None,
                },
            ),
            ev(
                4,
                EventPayload::PalConsultationStarted {
                    consultation_id: c2,
                    source_message_id: msg_id,
                    pal_id: p2,
                    pal_name: "B".into(),
                    pal_avatar: None,
                    pal_hue: None,
                    lane_thread_id: ThreadId::from_u128(42),
                    lane_turn_id: None,
                },
            ),
            ev(
                5,
                EventPayload::PalConsultationDelta { consultation_id: c1, pal_id: p1, text_delta: Some("A1 ".into()), tool_activity: None },
            ),
            ev(
                6,
                EventPayload::PalConsultationDelta { consultation_id: c2, pal_id: p2, text_delta: Some("B1 ".into()), tool_activity: None },
            ),
            ev(
                7,
                EventPayload::PalConsultationDelta { consultation_id: c1, pal_id: p1, text_delta: Some("A2".into()), tool_activity: None },
            ),
            ev(
                8,
                EventPayload::PalConsultationDelta { consultation_id: c2, pal_id: p2, text_delta: Some("B2".into()), tool_activity: None },
            ),
            // Stopped with empty final text keeps partial streamed text.
            ev(
                9,
                EventPayload::PalConsultationCompleted {
                    consultation_id: c1,
                    pal_id: p1,
                    status: PalConsultationStatus::Stopped,
                    text: String::new(),
                    error: None,
                    duration_ms: Some(90),
                    tools: Vec::new(),
                },
            ),
            // Failed records error and replaces text + tools when provided.
            ev(
                10,
                EventPayload::PalConsultationCompleted {
                    consultation_id: c2,
                    pal_id: p2,
                    status: PalConsultationStatus::Failed,
                    text: "partial".into(),
                    error: Some("provider timeout".into()),
                    duration_ms: Some(300),
                    tools: vec![PalConsultationToolActivity {
                        id: "err-tool".into(),
                        name: "search".into(),
                        summary: "timed out".into(),
                        completed: true,
                        is_error: true,
                    }],
                },
            ),
        ];

        let rows = project_transcript(&events);
        assert_eq!(rows.len(), 3, "duplicate PalMentionSent must deduplicate");
        assert!(matches!(&rows[0], TranscriptEntry::User { turn_id: t, pal_mentions, .. } if *t == turn_id && pal_mentions.len() == 2));
        assert!(matches!(
            &rows[1],
            TranscriptEntry::PalConsultation { id, status: PalConsultationStatus::Stopped, text, error: None, duration_ms: Some(90), .. }
                if *id == c1 && text == "A1 A2"
        ));
        assert!(matches!(
            &rows[2],
            TranscriptEntry::PalConsultation { id, status: PalConsultationStatus::Failed, text, error: Some(err), duration_ms: Some(300), tools, .. }
                if *id == c2 && text == "partial" && err == "provider timeout" && tools.len() == 1 && tools[0].is_error
        ));
    }

    #[test]
    fn drain_settled_holds_running_pal_consultation() {
        use chrono::{TimeZone, Utc};
        use uuid::Uuid;
        let thread_id = Uuid::from_u128(1);
        let msg_id = MessageId::from_u128(10);
        let consult_id = Uuid::from_u128(20);
        let at = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let mut fold = super::TranscriptFold::default();
        fold.apply(&ThreadEvent {
            seq: 1,
            thread_id,
            turn_id: Some(TurnId::from_u128(2)),
            at,
            payload: EventPayload::PalMentionSent {
                message_id: msg_id,
                message: UserMessage::text("@Riri hi"),
                pal_mentions: vec![ThreadPalMention { pal_id: Uuid::from_u128(30), display_name: "Riri".into() }],
                reply_to_consultation_id: None,
            },
        });
        fold.apply(&ThreadEvent {
            seq: 2,
            thread_id,
            turn_id: Some(TurnId::from_u128(2)),
            at,
            payload: EventPayload::PalConsultationStarted {
                consultation_id: consult_id,
                source_message_id: msg_id,
                pal_id: Uuid::from_u128(30),
                pal_name: "Riri".into(),
                pal_avatar: None,
                pal_hue: None,
                lane_thread_id: ThreadId::from_u128(40),
                lane_turn_id: None,
            },
        });
        fold.apply(&ThreadEvent {
            seq: 3,
            thread_id,
            turn_id: Some(TurnId::from_u128(3)),
            at,
            payload: EventPayload::TurnStarted {
                message_id: MessageId::from_u128(11),
                message: UserMessage::text("later"),
                interaction_mode: Default::default(),
            },
        });
        let drained = fold.drain_settled();
        assert_eq!(drained.len(), 1, "only the prompt before the running consultation drains");
        assert_eq!(fold.rows().len(), 2);
    }
}
