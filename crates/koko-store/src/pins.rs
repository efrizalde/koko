//! Pinned messages: the user's own markers on individual transcript
//! messages. Current state lives in `thread_message_pins`, maintained by
//! `message_pin_updated` events in the same transaction (see
//! `append_event_in_transaction`), so the table and the log never disagree.

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use koko_protocol::methods::{MessagePin, MessagePinRole};
use koko_protocol::{MessageId, ThreadId, TurnId};
use rusqlite::{Connection, params};

use crate::{Store, parse_time, parse_uuid};

/// Most pins one thread may hold. The panel list stays bounded and
/// scannable; pinning past the cap is refused with a plain message.
pub const MESSAGE_PINS_MAX: usize = 100;

impl Store {
    /// The thread's pins in transcript order, each marked when its turn was
    /// rewound away. A reverted pin is kept, never silently dropped. One pin
    /// record that no longer decodes is logged by message id and skipped, so
    /// it cannot hide every other pin; database errors still surface.
    pub fn message_pins(&self, thread_id: ThreadId) -> Result<Vec<MessagePin>> {
        self.with(|c| {
            let rewound = rewound_turn_ids(c, thread_id)?;
            let mut stmt = c.prepare(
                "SELECT message_id, turn_id, seq, role, preview, pinned_at
                 FROM thread_message_pins WHERE thread_id = ?1 ORDER BY seq, pinned_at",
            )?;
            let rows = stmt
                .query_map([thread_id.to_string()], |r| Ok((r.get::<_, String>(0)?, row_to_pin(r))))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut pins = Vec::with_capacity(rows.len());
            for (id, row) in rows {
                match row {
                    Ok(pin) => pins.push(pin),
                    Err(rusqlite::Error::FromSqlConversionFailure(_, _, error)) => {
                        tracing::warn!(target: "koko::store", id = %id, %error, "skipped a message pin record that could not be read");
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            Ok(pins
                .into_iter()
                .map(|mut pin| {
                    pin.reverted = rewound.contains(&pin.turn_id);
                    pin
                })
                .collect())
        })
    }

    pub fn message_pin(&self, thread_id: ThreadId, message_id: MessageId) -> Result<Option<MessagePin>> {
        Ok(self.message_pins(thread_id)?.into_iter().find(|pin| pin.message_id == message_id))
    }

    /// Resolve a message the user wants to pin against the thread's log:
    /// its turn, transcript position, role and a preview snapshot. Only the
    /// user's own messages and the main agent's completed messages resolve;
    /// anything else (a queued follow-up, a subagent's prose, an unknown id)
    /// is `None`, so a pin can never point at a message that is not there.
    pub fn message_pin_target(&self, thread_id: ThreadId, message_id: MessageId) -> Result<Option<MessagePin>> {
        use koko_protocol::event::EventPayload;
        let events = self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT seq, turn_id, payload FROM events
                 WHERE thread_id = ?1 AND json_extract(payload, '$.message_id') = ?2
                   AND kind IN ('turn_started', 'message_steered', 'async_questions_answered', 'assistant_message_completed')
                 ORDER BY seq",
            )?;
            let rows = stmt
                .query_map(params![thread_id.to_string(), message_id.to_string()], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })?;
        let mut found: Option<MessagePin> = None;
        for (seq, turn_id, payload) in events {
            let Some(turn_id) = turn_id.and_then(|id| id.parse::<TurnId>().ok()) else { continue };
            let payload: EventPayload = match serde_json::from_str(&payload) {
                Ok(payload) => payload,
                Err(error) => {
                    // One damaged segment must not stop a later segment of
                    // the same message from resolving as the pin target.
                    tracing::warn!(target: "koko::store", %message_id, %error, "skipped a message segment that could not be read while resolving a pin");
                    continue;
                }
            };
            let (role, text) = match &payload {
                EventPayload::TurnStarted { message, .. }
                | EventPayload::MessageSteered { message, .. }
                | EventPayload::AsyncQuestionsAnswered { message, .. } => (MessagePinRole::User, message.plain_text()),
                EventPayload::AssistantMessageCompleted { origin, text, .. } => {
                    if !matches!(origin, koko_protocol::EventOrigin::Root) {
                        continue;
                    }
                    (MessagePinRole::Assistant, text.clone())
                }
                _ => continue,
            };
            match &mut found {
                // Later segments of the same assistant message move the pin's
                // position to the message's end; the preview stays its opening.
                Some(pin) if pin.role == MessagePinRole::Assistant && role == MessagePinRole::Assistant => {
                    pin.seq = seq;
                    pin.turn_id = turn_id;
                }
                Some(_) => {}
                None => {
                    let preview = crate::reply_preview::reply_preview(&text)
                        .unwrap_or_else(|| if role == MessagePinRole::User { "Attachment".into() } else { "Message".into() });
                    found = Some(MessagePin { message_id, turn_id, seq, role, preview, pinned_at: chrono::Utc::now(), reverted: false });
                }
            }
        }
        Ok(found)
    }
}

fn row_to_pin(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessagePin> {
    Ok(MessagePin {
        message_id: parse_uuid(r.get(0)?)?,
        turn_id: parse_uuid(r.get(1)?)?,
        seq: r.get(2)?,
        role: match r.get::<_, String>(3)?.as_str() {
            "assistant" => MessagePinRole::Assistant,
            _ => MessagePinRole::User,
        },
        preview: r.get(4)?,
        pinned_at: parse_time(r.get(5)?)?,
        reverted: false,
    })
}

/// Turns a rewind took away, mirroring the client's `rewoundTurnIds`: a
/// revert marks its target turn and every later turn that had already
/// started when the revert landed. Turns started after it stay live.
fn rewound_turn_ids(c: &Connection, thread_id: ThreadId) -> Result<HashSet<TurnId>> {
    let mut stmt = c.prepare(
        "SELECT seq, turn_id, kind FROM events
         WHERE thread_id = ?1 AND turn_id IS NOT NULL ORDER BY seq",
    )?;
    let rows = stmt
        .query_map([thread_id.to_string()], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut order: Vec<TurnId> = Vec::new();
    let mut start_seq: HashMap<TurnId, i64> = HashMap::new();
    let mut reverts: Vec<(TurnId, i64)> = Vec::new();
    for (seq, turn_id, kind) in rows {
        let Ok(turn_id) = turn_id.parse::<TurnId>() else { continue };
        if let std::collections::hash_map::Entry::Vacant(entry) = start_seq.entry(turn_id) {
            entry.insert(i64::MAX);
            order.push(turn_id);
        }
        if kind == "workspace_reverted" {
            // The event's own turn is the revert target; the payload names it too.
            reverts.push((turn_id, seq));
        } else if seq < start_seq[&turn_id] {
            start_seq.insert(turn_id, seq);
        }
    }
    let mut rewound = HashSet::new();
    for (target, revert_seq) in reverts {
        let Some(index) = order.iter().position(|turn| *turn == target) else { continue };
        for turn in &order[index..] {
            if start_seq[turn] < revert_seq {
                rewound.insert(*turn);
            }
        }
    }
    Ok(rewound)
}

/// Apply one pin event to the table. Called from
/// `append_event_in_transaction` so the row and the log commit together.
pub(crate) fn apply_pin_event(
    c: &Connection,
    thread_id: ThreadId,
    message_id: MessageId,
    pinned: bool,
    pin: Option<&MessagePin>,
) -> Result<()> {
    if pinned {
        let Some(pin) = pin else { return Ok(()) };
        c.execute(
            "INSERT INTO thread_message_pins(thread_id, message_id, turn_id, seq, role, preview, pinned_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(thread_id, message_id) DO UPDATE SET
               turn_id = excluded.turn_id, seq = excluded.seq, role = excluded.role,
               preview = excluded.preview, pinned_at = excluded.pinned_at",
            params![
                thread_id.to_string(),
                pin.message_id.to_string(),
                pin.turn_id.to_string(),
                pin.seq,
                match pin.role {
                    MessagePinRole::User => "user",
                    MessagePinRole::Assistant => "assistant",
                },
                pin.preview,
                pin.pinned_at.to_rfc3339(),
            ],
        )?;
    } else {
        c.execute(
            "DELETE FROM thread_message_pins WHERE thread_id = ?1 AND message_id = ?2",
            params![thread_id.to_string(), message_id.to_string()],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use koko_protocol::event::EventPayload;
    use koko_protocol::{PermissionMode, Project, ProviderInstance, ProviderKind, RewindConversation, Thread, ThreadStatus};
    use uuid::Uuid;

    fn project(store: &Store) -> Project {
        let now = Utc::now();
        let project = Project {
            repo: None,
            repos: Vec::new(),
            id: Uuid::now_v7(),
            name: "koko".into(),
            path: format!("/tmp/{}", Uuid::now_v7()),
            is_git: false,
            worktrees_default: None,
            task_prefix: None,
            brief_in_all_threads: false,
            coordinator: None,
            space_id: None,
            created_at: now,
            updated_at: now,
            kind: Default::default(),
            members: Vec::new(),
            worktree_copy: Vec::new(),
            roots: Vec::new(),
            roots_revision: 0,
            worktree_seed: true,
            instructions_offer_dismissed: false,
        };
        store.project_insert(&project).unwrap();
        project
    }

    fn thread(store: &Store, project: &Project) -> Thread {
        let now = Utc::now();
        let thread = Thread {
            roots: Vec::new(),
            id: Uuid::now_v7(),
            project_id: project.id,
            title: "Pins".into(),
            provider: ProviderInstance::default_for(ProviderKind::Codex),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            snoozed_until: None,
            snoozed_indefinitely: false,
            snooze_woke_at: None,
            last_turn_attention: None,
            recap: None,
            problem: None,
            archived_with: None,
            latest_reply_preview: None,
            next_turn_target: None,
            read_only: false,
            subagent: None,
            delegation: None,
            members: Vec::new(),
            forked_from: None,
            diff_layout: None,
            interaction_mode: Default::default(),
            branch: None,
            tags: Vec::new(),
            quoted_from: None,
            comparison_group_id: None,
        };
        store.thread_upsert(&thread).unwrap();
        thread
    }

    fn pin(message_id: MessageId, turn_id: TurnId, seq: i64) -> MessagePin {
        MessagePin {
            message_id,
            turn_id,
            seq,
            role: MessagePinRole::Assistant,
            preview: "the decision".into(),
            pinned_at: Utc::now(),
            reverted: false,
        }
    }

    #[test]
    fn pin_events_maintain_the_table_in_transcript_order() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&store, &project);
        let turn = Uuid::now_v7();
        let later = Uuid::now_v7();
        let earlier = Uuid::now_v7();
        for pin in [pin(later, turn, 9), pin(earlier, turn, 3)] {
            store
                .event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: pin.message_id, pinned: true, pin: Some(pin) })
                .unwrap();
        }
        let pins = store.message_pins(thread.id).unwrap();
        assert_eq!(pins.iter().map(|p| p.message_id).collect::<Vec<_>>(), vec![earlier, later], "transcript order, not pin order");
        assert!(pins.iter().all(|p| !p.reverted));

        store.event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: earlier, pinned: false, pin: None }).unwrap();
        let pins = store.message_pins(thread.id).unwrap();
        assert_eq!(pins.len(), 1);
        assert_eq!(pins[0].message_id, later);
        // Unpinning again is a no-op, and re-pinning updates in place.
        store.event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: earlier, pinned: false, pin: None }).unwrap();
        assert_eq!(store.message_pins(thread.id).unwrap().len(), 1);
    }

    #[test]
    fn a_pin_whose_turn_was_rewound_is_marked_not_dropped() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&store, &project);
        let kept_turn = Uuid::now_v7();
        let rewound_turn = Uuid::now_v7();
        let kept = Uuid::now_v7();
        let gone = Uuid::now_v7();
        // Turn starts in the log: kept first, then the one a revert takes away.
        store.event_append(thread.id, Some(kept_turn), EventPayload::TurnResumed).unwrap();
        store.event_append(thread.id, Some(rewound_turn), EventPayload::TurnResumed).unwrap();
        for pin in [pin(kept, kept_turn, 1), pin(gone, rewound_turn, 2)] {
            store
                .event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: pin.message_id, pinned: true, pin: Some(pin) })
                .unwrap();
        }
        assert!(store.message_pins(thread.id).unwrap().iter().all(|p| !p.reverted));
        store
            .event_append(
                thread.id,
                Some(rewound_turn),
                EventPayload::WorkspaceReverted {
                    to_turn_id: rewound_turn,
                    commit: "abc".into(),
                    files_restored: true,
                    conversation: RewindConversation::Forked,
                    removed_turn_ids: Vec::new(),
                },
            )
            .unwrap();
        let pins = store.message_pins(thread.id).unwrap();
        assert_eq!(pins.len(), 2, "the reverted pin stays listed");
        assert!(!pins[0].reverted);
        assert!(pins[1].reverted, "the rewound turn's pin is marked");
    }

    #[test]
    fn one_damaged_pin_record_does_not_block_the_rest() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&store, &project);
        let turn = Uuid::now_v7();
        let kept = Uuid::now_v7();
        let damaged = Uuid::now_v7();
        for pin in [pin(kept, turn, 1), pin(damaged, turn, 2)] {
            store
                .event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: pin.message_id, pinned: true, pin: Some(pin) })
                .unwrap();
        }
        store
            .with(|c| Ok(c.execute("UPDATE thread_message_pins SET pinned_at = 'bogus' WHERE message_id = ?1", [damaged.to_string()])?))
            .unwrap();
        let pins = store.message_pins(thread.id).unwrap();
        assert_eq!(pins.iter().map(|p| p.message_id).collect::<Vec<_>>(), vec![kept], "the readable pin still lists");
    }

    #[test]
    fn pins_cascade_with_the_thread() {
        let store = Store::open_in_memory().unwrap();
        let project = project(&store);
        let thread = thread(&store, &project);
        let message = Uuid::now_v7();
        let pin = pin(message, Uuid::now_v7(), 1);
        store.event_append(thread.id, None, EventPayload::MessagePinUpdated { message_id: message, pinned: true, pin: Some(pin) }).unwrap();
        assert_eq!(store.message_pins(thread.id).unwrap().len(), 1);
        store.with(|c| Ok(c.execute("DELETE FROM threads WHERE id = ?1", [thread.id.to_string()])?)).unwrap();
        assert!(store.message_pins(thread.id).unwrap().is_empty());
    }
}
