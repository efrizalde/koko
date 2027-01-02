//! Open tool calls and turns, read without decoding transcript payloads.
//!
//! Restart reconcile and turn settlement need to know which tool calls never
//! reported a result. Tool inputs and outputs can be megabytes, so this reads
//! only event identity columns plus the call id and origin extracted in SQL.

use std::collections::HashMap;

use super::*;

/// One tool call with no final result yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenToolCall {
    pub id: String,
    pub turn_id: Option<TurnId>,
    pub seq: EventSeq,
    /// False for a call nested under a provider subagent in the root log.
    pub root_origin: bool,
    /// The provider subagent task that owns a nested call, when recorded.
    pub origin_task_id: Option<String>,
}

/// The open work one thread log still claims.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OpenWork {
    pub tool_calls: Vec<OpenToolCall>,
    /// The latest turn that started or resumed and has not settled.
    pub open_turn_id: Option<TurnId>,
}

#[derive(Default)]
struct TurnState {
    open: bool,
    last_settled_seq: Option<EventSeq>,
    /// Seq of the latest start or resume, so the latest open turn is the
    /// one that most recently started or resumed, not the newest turn id
    /// the log first mentioned.
    last_opened_seq: EventSeq,
}

impl Store {
    /// A cheap shape check for one thread log: event count, sequence span and
    /// total payload size. Reconcile checkpoints store this so a later start
    /// can skip an unchanged log after one aggregate query instead of
    /// rereading its history. Any append, removal or payload-size change
    /// changes the value.
    pub fn event_log_fingerprint(&self, thread_id: ThreadId) -> Result<String> {
        self.with(|c| {
            let (count, max_seq, sum_seq, payload_bytes): (i64, i64, i64, i64) = c.query_row(
                "SELECT COUNT(*), COALESCE(MAX(seq), 0), COALESCE(SUM(seq), 0), \
                 COALESCE(SUM(length(payload)), 0) FROM events WHERE thread_id = ?1",
                [thread_id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            Ok(format!("{count}:{max_seq}:{sum_seq}:{payload_bytes}"))
        })
    }

    /// Tool calls that can still read as running, and the open turn.
    ///
    /// A completion closes the most recent start with its id, matching the
    /// transcript projection when a provider reuses an id. A call whose turn
    /// already settled after it started is not open: the projection marks it
    /// complete at that settlement, so it cannot read as running. A call
    /// started after its turn settled (background work reporting late) stays
    /// open until its own result or the next settlement of that turn.
    pub fn open_work(&self, thread_id: ThreadId) -> Result<OpenWork> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT seq, turn_id, kind, \
                        json_extract(payload, '$.call.id'), \
                        json_extract(payload, '$.tool_call_id'), \
                        json_extract(payload, '$.origin.kind'), \
                        json_extract(payload, '$.origin.task_id') \
                 FROM events \
                 WHERE thread_id = ?1 AND kind IN \
                   ('turn_started', 'turn_resumed', 'turn_completed', 'turn_failed', \
                    'tool_call_started', 'tool_call_completed') \
                 ORDER BY seq",
            )?;
            let rows = statement.query_map([thread_id.to_string()], |row| {
                Ok((
                    row.get::<_, EventSeq>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                ))
            })?;
            let mut turns: HashMap<TurnId, TurnState> = HashMap::new();
            let mut latest_turn: Option<TurnId> = None;
            let mut calls: Vec<OpenToolCall> = Vec::new();
            for row in rows {
                let (seq, turn_id, kind, call_id, completed_id, origin_kind, origin_task_id) = row?;
                let turn_id = turn_id.map(parse_uuid).transpose()?;
                match kind.as_str() {
                    "turn_started" | "turn_resumed" => {
                        if let Some(turn_id) = turn_id {
                            let state = turns.entry(turn_id).or_default();
                            state.open = true;
                            state.last_opened_seq = seq;
                            latest_turn = Some(turn_id);
                        }
                    }
                    "turn_completed" | "turn_failed" => {
                        if let Some(turn_id) = turn_id {
                            let state = turns.entry(turn_id).or_default();
                            state.open = false;
                            state.last_settled_seq = Some(seq);
                            latest_turn = Some(turn_id);
                        }
                    }
                    "tool_call_started" => {
                        if let Some(id) = call_id.filter(|id| !id.is_empty()) {
                            calls.push(OpenToolCall {
                                id,
                                turn_id: turn_id.or(latest_turn),
                                seq,
                                root_origin: origin_kind.as_deref() != Some("agent"),
                                origin_task_id,
                            });
                        }
                    }
                    "tool_call_completed" => {
                        if let Some(id) = completed_id
                            && let Some(index) = calls.iter().rposition(|call| call.id == id)
                        {
                            calls.remove(index);
                        }
                    }
                    _ => {}
                }
            }
            calls.retain(|call| {
                let Some(turn_id) = call.turn_id else { return true };
                match turns.get(&turn_id).and_then(|state| state.last_settled_seq) {
                    Some(settled_seq) => call.seq > settled_seq,
                    None => true,
                }
            });
            let open_turn_id =
                turns.iter().filter(|(_, state)| state.open).max_by_key(|(_, state)| state.last_opened_seq).map(|(turn_id, _)| *turn_id);
            Ok(OpenWork { tool_calls: calls, open_turn_id })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (Store, ThreadId) {
        let store = Store::open_in_memory().unwrap();
        let project = Uuid::now_v7();
        let thread = Uuid::now_v7();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO projects(id,name,path,is_git,created_at,updated_at) VALUES(?1,'Open work','/scratch',0,'2026-12-15T00:00:00Z','2026-12-15T00:00:00Z')",
                    [project.to_string()],
                )?;
                c.execute(
                    "INSERT INTO threads(id,project_id,title,provider_kind,provider_instance,permission_mode,status,cwd,created_at,updated_at) \
                     VALUES(?1,?2,'Open work','claude_code','default','supervised','running','/scratch','2026-12-15T00:00:00Z','2026-12-15T00:00:00Z')",
                    params![thread.to_string(), project.to_string()],
                )?;
                Ok(())
            })
            .unwrap();
        (store, thread)
    }

    fn started(store: &Store, thread: ThreadId, turn: TurnId, id: &str) {
        store
            .event_append(
                thread,
                Some(turn),
                EventPayload::ToolCallStarted {
                    call: ToolCall { id: id.into(), name: "Read".into(), input: serde_json::json!({}), parent_id: None },
                    origin: EventOrigin::Root,
                },
            )
            .unwrap();
    }

    #[test]
    fn open_work_closes_the_latest_duplicate_and_skips_settled_turns() {
        let (store, thread) = fixture();
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        for turn in [first, second] {
            store
                .event_append(
                    thread,
                    Some(turn),
                    EventPayload::TurnStarted {
                        message_id: Uuid::now_v7(),
                        message: UserMessage::text("work"),
                        interaction_mode: Default::default(),
                    },
                )
                .unwrap();
        }
        started(&store, thread, first, "settled");
        started(&store, thread, second, "dup");
        started(&store, thread, second, "dup");
        started(&store, thread, second, "open");
        store
            .event_append(
                thread,
                Some(second),
                EventPayload::ToolCallCompleted {
                    tool_call_id: "dup".into(),
                    output: serde_json::json!("done"),
                    output_omitted: false,
                    stream_recoverable: false,
                    is_error: false,
                    result_unknown: false,
                },
            )
            .unwrap();
        store
            .event_append(
                thread,
                Some(first),
                EventPayload::TurnCompleted {
                    stop_reason: StopReason::Completed,
                    usage: Usage::default(),
                    cost_usd: None,
                    duration_ms: 1,
                    terminal_message_id: None,
                    quiet: false,
                },
            )
            .unwrap();

        let open = store.open_work(thread).unwrap();
        assert_eq!(open.open_turn_id, Some(second));
        assert_eq!(open.tool_calls.iter().map(|call| call.id.as_str()).collect::<Vec<_>>(), ["dup", "open"]);
        assert!(open.tool_calls.iter().all(|call| call.turn_id == Some(second) && call.root_origin));

        // A call started after its turn settled can still read as running.
        started(&store, thread, first, "late");
        let open = store.open_work(thread).unwrap();
        assert_eq!(open.tool_calls.iter().map(|call| call.id.as_str()).collect::<Vec<_>>(), ["dup", "open", "late"]);
    }

    #[test]
    fn open_work_names_the_resumed_turn_as_the_latest_open_turn() {
        let (store, thread) = fixture();
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        for turn in [first, second] {
            store.event_append(thread, Some(turn), EventPayload::TurnResumed).unwrap();
        }
        assert_eq!(store.open_work(thread).unwrap().open_turn_id, Some(second));

        // Resuming the older turn makes it the latest open turn again, even
        // though the newer turn never settled.
        store.event_append(thread, Some(first), EventPayload::TurnResumed).unwrap();
        assert_eq!(store.open_work(thread).unwrap().open_turn_id, Some(first));
    }

    #[test]
    fn event_log_fingerprint_changes_when_the_log_changes_shape() {
        let (store, thread) = fixture();
        let empty = store.event_log_fingerprint(thread).unwrap();
        let turn = Uuid::now_v7();
        store
            .event_append(
                thread,
                Some(turn),
                EventPayload::TurnStarted {
                    message_id: Uuid::now_v7(),
                    message: UserMessage::text("work"),
                    interaction_mode: Default::default(),
                },
            )
            .unwrap();
        let appended = store.event_log_fingerprint(thread).unwrap();
        assert_ne!(empty, appended);
        assert_eq!(appended, store.event_log_fingerprint(thread).unwrap());
    }
}
